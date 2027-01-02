// Generic ACP (Agent Client Protocol) v1 runner for Herald. Drives any ACP-compatible binary over stdio
// using core/protocols/acp.mjs, persists sessionId in /session/acp/session.json, checkpoints updates, and
// sends `session/cancel` on SIGTERM.
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {notes} from './notes.mjs';

const CALL_CHECKPOINT_CHARS = 4000;
const MESSAGE_CHECKPOINT_CHARS = 24000;
const BROKER_RETRY_MS = 120000;

/**
 * Pure handler that collects ACP `session/update` notifications and emits checkpoints.
 * @param {(kind: string, text: string) => void} [onCheckpoint]
 */
export function createAcpUpdateHandler(onCheckpoint) {
 let messageText = '';
 let thoughtText = '';
 const toolCalls = [];

 return {
  /** @param {any} params */
  onUpdate(params) {
   const u = params?.update || params || {};
   const kind = u.sessionUpdate || u.type;
   if (kind === 'agent_message_chunk') {
    const t = u.content?.text ?? u.text ?? '';
    if (t) messageText += String(t);
   } else if (kind === 'agent_thought_chunk') {
    const t = u.content?.text ?? u.text ?? '';
    if (t) {
     thoughtText += String(t);
     onCheckpoint?.('assistant/thought', String(t).slice(0, CALL_CHECKPOINT_CHARS));
    }
   } else if (kind === 'tool_call' || kind === 'tool_call_update') {
    toolCalls.push(u);
    onCheckpoint?.('tool/call', JSON.stringify(u).slice(0, CALL_CHECKPOINT_CHARS));
   }
  },
  flush() {
   if (messageText) onCheckpoint?.('assistant/message', messageText.slice(0, MESSAGE_CHECKPOINT_CHARS));
  },
  get text() { return messageText.trim(); },
  get thought() { return thoughtText.trim(); },
  get toolCalls() { return toolCalls; },
 };
}

/** Dynamically load the shared ACP client module without relative core imports. */
async function loadAcpModule() {
 const modPath = process.env.HERALD_ACP_MODULE || '/opt/worker/core/protocols/acp.mjs';
 return import(pathToFileURL(modPath).href);
}

const delayMs = ms => new Promise(r => setTimeout(r, ms));
async function brokerFetch(url, opts) {
 const until = Date.now() + BROKER_RETRY_MS;
 for (let wait = 1000; ; wait = Math.min(wait * 2, 10000)) {
  try { return await fetch(url, opts); } catch (e) {
   if ((e?.cause?.code || e?.code) !== 'ECONNREFUSED' || Date.now() + wait > until) throw e;
   await delayMs(wait);
  }
 }
}

function readSavedSessionId(sessionFile) {
 try {
  if (!existsSync(sessionFile)) return null;
  const j = JSON.parse(readFileSync(sessionFile, 'utf8'));
  return typeof j?.sessionId === 'string' && j.sessionId ? j.sessionId : null;
 } catch { return null; }
}

function saveSessionId(sessionFile, sessionId) {
 if (!sessionId) return;
 writeFileSync(sessionFile, JSON.stringify({sessionId, updated: new Date().toISOString()}, null, 2));
}

export async function runMain({worker = '/opt/worker', session = '/session', tmp = '/tmp', workspace = '/workspace'} = {}) {
 const {systemFor, sessionSystem} = await import(`${worker}/prompts/index.mjs`);
 const {AGENT, OWNER, TZ} = await import(`${worker}/core/profile.mjs`);
 const {createAcpClient} = await loadAcpModule();

 let raw = '';
 if (process.env.HERALD_INPUT) {
  raw = readFileSync(process.env.HERALD_INPUT, 'utf8');
  rmSync(process.env.HERALD_INPUT, {force: true});
 } else {
  for await (const chunk of process.stdin) raw += chunk;
 }
 const task = JSON.parse(raw);

 const call = async (path, body) => {
  const r = await brokerFetch(task.broker + path, {
   method: body ? 'POST' : 'GET',
   headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
   body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || (task.locale === 'en' ? `Control service request failed` : '控制服务请求失败'));
  return d;
 };
 const checkpoint = (kind, text) => call('/checkpoint', {executor: 'acp', kind, text}).catch(() => {});

 const home = `${session}/acp`;
 const sessionFile = `${home}/session.json`;
 mkdirSync(home, {recursive: true});
 mkdirSync(`${session}/home`, {recursive: true});
 writeFileSync(`${tmp}/herald-task.json`, JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});
 writeFileSync(`${session}/index.json`, JSON.stringify({
  identity: AGENT, owner: OWNER, timezone: TZ, now: new Date().toISOString(), workspace: task.space, mode: task.mode,
  executor: 'acp', audience: task.audience, chat: task.chat || null, notes: `${session}/notes.md`,
  continuity: `${session}/continuity.json`, guides: task.guides, knowledge: task.knowledge,
 }, null, 2));
 writeFileSync(`${session}/continuity.json`, JSON.stringify(task.continuity || {}, null, 2));
 if (!existsSync(`${session}/notes.md`)) writeFileSync(`${session}/notes.md`, (task.locale === 'en' ? `# Session notes\n\n` : '# 会话笔记\n\n'));

 const command = process.env.HERALD_ACP_BIN || task.command;
 if (!command) {
  await call('/failure', {error: (task.locale === 'en' ? `ACP configuration requires a command.` : 'ACP 执行器缺少 command 配置')});
  process.exitCode = 1;
  return;
 }
 const args = Array.isArray(task.args) && task.args.length ? task.args : ['acp'];

 const savedSession = readSavedSessionId(sessionFile);
 const rules = `${systemFor(task)}\n\n${notes(task, {AGENT})}\n`;
 const {system: instructions, update} = sessionSystem(rules, `${home}/system.json`, !savedSession);
 const userPrompt = update ? `${task.prompt}\n\n${update}` : task.prompt;
 let fullPrompt = savedSession ? userPrompt : `${instructions}\n\n${userPrompt}`;
 const redact = s => task.token ? String(s ?? '').split(task.token).join('[redacted]') : String(s ?? '');

 const relayEnv = task.hasRelay
  ? {
     HERALD_TOKEN: task.token,
     OPENAI_BASE_URL: `${task.broker}/v1/acp`,
     OPENAI_API_KEY: task.token,
     ANTHROPIC_BASE_URL: `${task.broker}/v1/acp`,
     ANTHROPIC_API_KEY: task.token,
    }
  : {};
 const env = {
  ...process.env,
  ...(task.env && typeof task.env === 'object' ? task.env : {}),
  ...relayEnv,
  HOME: `${session}/home`,
  TZ,
  NO_COLOR: '1',
 };

 const mcpServers = [
  {
   name: 'herald',
   command: 'node',
   args: ['/opt/herald-mcp/core/mcp/server.mjs'],
   env: {
    HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}),
    HERALD_PROFILE: process.env.HERALD_PROFILE || '',
   },
  },
  ...(task.mcpServers || []),
 ];

 let activeSessionId = savedSession;
 let prompting = false;
 let stopping = false;
 let stderr = '';
 const updates = createAcpUpdateHandler((kind, text) => { void checkpoint(kind, text); });
 const client = createAcpClient({
  command,
  args,
  cwd: workspace,
  env,
  mode: task.mode || 'work',
  timeoutMs: 1800000,
  onUpdate: params => { if (prompting) updates.onUpdate(params); }, // Ignore session/load history.
  onStderr: s => { stderr = (stderr + s).slice(-6000); },
 });

 process.on('SIGTERM', () => {
  stopping = true;
  if (activeSessionId) client.cancel(activeSessionId);
  void client.close();
 });

 try {
  await client.initialize({name: 'herald', version: '0.2.2'});
  if (savedSession) {
   try {
    await client.loadSession({sessionId: savedSession, cwd: workspace, mcpServers});
   } catch {
    const created = await client.newSession({cwd: workspace, mcpServers});
    activeSessionId = created?.sessionId || null;
    fullPrompt = instructions ? `${instructions}\n\n${task.prompt}` : task.prompt;
   }
  } else {
   const created = await client.newSession({cwd: workspace, mcpServers});
   activeSessionId = created?.sessionId || null;
  }
  prompting = true;
  const result = await client.prompt({sessionId: activeSessionId, prompt: fullPrompt});
  updates.flush();
  const text = (updates.text || String(result?.text || '')).trim();
  if (stopping) {
   process.exitCode = 1;
  } else if (!text) {
   const tail = redact(stderr || (task.locale === 'en' ? `No output` : '没有输出')).slice(-1200);
   await call('/failure', {error: (task.locale === 'en' ? `ACP returned no reply: ${tail}` : `ACP 执行器未返回答复：${tail}`)});
   process.exitCode = 1;
  } else {
   saveSessionId(sessionFile, activeSessionId);
   let schedule = null;
   try {
    if (existsSync(`${tmp}/herald-schedule.json`)) schedule = JSON.parse(readFileSync(`${tmp}/herald-schedule.json`, 'utf8'));
   } catch {}
   await call('/result', {executor: 'acp', text, schedule});
  }
 } catch (e) {
  if (!stopping) {
   await call('/failure', {error: redact(e?.message || e).slice(0, 1500)}).catch(() => {});
  }
  process.exitCode = 1;
 } finally {
  await client.close();
 }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await runMain();
