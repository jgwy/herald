// OpenCode CLI as a Herald harness. Runs inside the task container; every model call goes through
// the control service's /v1/opencode relay so no provider credential ever enters the container.
// Supports both `opencode run --format json [--auto]` (strict LF-only NDJSON) and `opencode acp` (ACP v1).
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {notes} from './notes.mjs';

const CALL_CHECKPOINT_CHARS = 4000;
const MESSAGE_CHECKPOINT_CHARS = 24000;
const BROKER_RETRY_MS = 120000;

/**
 * Pure parser for one OpenCode `run --format json` NDJSON event object.
 * @param {any} e
 * @returns {{kind: string, sessionId?: string, text?: string, delta?: string, tool?: any, error?: string}}
 */
export function parseOpenCodeEvent(e) {
 if (!e || typeof e !== 'object') return {kind: 'ignored'};
 const sessionId = typeof e.sessionID === 'string'
  ? e.sessionID
  : typeof e.sessionId === 'string'
   ? e.sessionId
   : typeof e.session_id === 'string'
    ? e.session_id
    : undefined;
 const type = String(e.type || '');
 const part = e.part || {};

 if (type === 'tool_use' || type === 'tool_call') {
  const tool = {
   name: part.tool || part.name || e.tool || e.name || 'tool',
   callId: part.callID || part.id || e.id || undefined,
   state: part.state || e.state || undefined,
   input: part.state?.input ?? part.input ?? e.input ?? undefined,
   output: part.state?.output ?? part.output ?? e.output ?? undefined,
  };
  return {kind: 'tool', sessionId, tool};
 }
 if (type === 'text' || type === 'message') {
  const text = typeof part.text === 'string'
   ? part.text
   : typeof e.text === 'string'
    ? e.text
    : typeof e.content === 'string'
     ? e.content
     : '';
  return {kind: 'text', sessionId, text};
 }
 if (type === 'text_delta' || type === 'delta') {
  const delta = typeof part.delta === 'string' ? part.delta : typeof e.delta === 'string' ? e.delta : '';
  return {kind: 'delta', sessionId, delta};
 }
 if (type === 'step_finish' || type === 'done' || type === 'session.idle') {
  const text = typeof part.text === 'string' ? part.text : typeof e.text === 'string' ? e.text : undefined;
  return {kind: 'done', sessionId, text};
 }
 if (type === 'error' || e.error) {
  const err = e.error?.message || e.error?.data?.message || (typeof e.error === 'string' ? e.error : '') || e.message || JSON.stringify(e);
  return {kind: 'error', sessionId, error: String(err)};
 }
 return {kind: 'other', sessionId};
}

/**
 * Stateful collector for OpenCode `run --format json` events.
 * @param {(kind: string, text: string) => void} [onCheckpoint]
 */
export function createOpenCodeCollector(onCheckpoint) {
 let sessionId = null;
 let streamed = '';
 let lastText = '';
 let lastError = '';
 const tools = [];

 return {
  /** @param {any} event */
  push(event) {
   const parsed = parseOpenCodeEvent(event);
   if (parsed.sessionId) sessionId = parsed.sessionId;
   if (parsed.kind === 'tool') {
    tools.push(parsed.tool);
    onCheckpoint?.('tool/call', JSON.stringify(parsed.tool).slice(0, CALL_CHECKPOINT_CHARS));
   } else if (parsed.kind === 'delta' && parsed.delta) {
    streamed += parsed.delta;
   } else if (parsed.kind === 'text' && parsed.text) {
    lastText = parsed.text;
    streamed = '';
    onCheckpoint?.('assistant/message', parsed.text.slice(0, MESSAGE_CHECKPOINT_CHARS));
   } else if (parsed.kind === 'done' && parsed.text) {
    lastText = parsed.text;
   } else if (parsed.kind === 'error') {
    lastError = parsed.error || 'Unknown error';
    onCheckpoint?.('error', lastError.slice(0, CALL_CHECKPOINT_CHARS));
   }
   return parsed;
  },
  get sessionId() { return sessionId; },
  get text() { return (lastText || streamed).trim(); },
  get error() { return lastError; },
  get tools() { return tools; },
 };
}

/**
 * Build `/tmp/opencode.json` pointing model calls to the broker relay and attaching MCP servers.
 * @param {any} task
 */
export function buildOpenCodeConfig(task) {
 const modelId = task.model || 'default';
 const mcp = {
  herald: {
   type: 'local',
   command: ['node', '/opt/herald-mcp/core/mcp/server.mjs'],
   enabled: true,
   environment: {
    HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}),
    HERALD_PROFILE: process.env.HERALD_PROFILE || '',
   },
  },
 };
 for (const m of task.mcpServers || []) {
  if (!m?.name || m.name === 'herald') continue;
  if (m.url) {
   mcp[m.name] = {type: 'remote', url: m.url, enabled: true, ...(m.headers ? {headers: m.headers} : {})};
  } else if (m.command) {
   mcp[m.name] = {
    type: 'local',
    command: [m.command, ...(Array.isArray(m.args) ? m.args : [])],
    enabled: true,
    ...(m.env ? {environment: m.env} : {}),
   };
  }
 }
 return {
  $schema: 'https://opencode.ai/config.json',
  model: `herald/${modelId}`,
  provider: {
   herald: {
    npm: '@ai-sdk/openai-compatible',
    name: 'Herald Relay',
    options: {
     baseURL: `${task.broker}/v1/opencode`,
     apiKey: '{env:HERALD_TOKEN}',
    },
    models: {
     [modelId]: {name: modelId},
    },
   },
  },
  // ACP gets its MCP list via session/new or session/load after capability negotiation.
  // Defining the same services here would launch them twice.
  mcp: task.transport === 'acp' ? {} : mcp,
 };
}

/** Dynamically load the shared ACP/JSONL protocol module without relative core imports. */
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

function readSchedule(tmp) {
 try {
  return existsSync(`${tmp}/herald-schedule.json`) ? JSON.parse(readFileSync(`${tmp}/herald-schedule.json`, 'utf8')) : null;
 } catch { return null; }
}

export async function runMain({worker = '/opt/worker', session = '/session', tmp = '/tmp', workspace = '/workspace'} = {}) {
 const {systemFor, sessionSystem} = await import(`${worker}/prompts/index.mjs`);
 const {AGENT, OWNER, TZ} = await import(`${worker}/core/profile.mjs`);
 const {createAcpClient, createJsonlParser} = await loadAcpModule();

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
 const checkpoint = (kind, text) => call('/checkpoint', {executor: 'opencode', kind, text}).catch(() => {});

 const scope = /^profile-[a-f0-9]{64}$/.test(task.sessionScope) ? '/' + task.sessionScope : '';
 const home = `${session}/opencode${scope}`;
 const userHome = scope ? `${home}/home` : `${session}/home`;
 const sessionFile = `${home}/session.json`;
 mkdirSync(home, {recursive: true});
 mkdirSync(userHome, {recursive: true});
 writeFileSync(`${tmp}/herald-task.json`, JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});
 writeFileSync(`${session}/index.json`, JSON.stringify({
  identity: AGENT, owner: OWNER, timezone: TZ, now: new Date().toISOString(), workspace: task.space, mode: task.mode,
  executor: 'opencode', audience: task.audience, chat: task.chat || null, notes: `${session}/notes.md`,
  continuity: `${session}/continuity.json`, guides: task.guides, knowledge: task.knowledge,
 }, null, 2));
 writeFileSync(`${session}/continuity.json`, JSON.stringify(task.continuity || {}, null, 2));
 if (!existsSync(`${session}/notes.md`)) writeFileSync(`${session}/notes.md`, (task.locale === 'en' ? `# Session notes\n\n` : '# 会话笔记\n\n'));

 // Contains this run's broker token and remote MCP headers. Keep it on the container tmpfs.
 const configPath = `${tmp}/opencode.json`;
 writeFileSync(configPath, JSON.stringify(buildOpenCodeConfig(task), null, 2), {mode: 0o600});

 const savedSession = readSavedSessionId(sessionFile);
 const rules = `${systemFor(task)}\n\n${notes(task, {AGENT})}\n`;
 const {system: instructions, update} = sessionSystem(rules, `${home}/system.json`, !savedSession);
 const userPrompt = update ? `${task.prompt}\n\n${update}` : task.prompt;
 let fullPrompt = savedSession ? userPrompt : `${instructions}\n\n${userPrompt}`;
 const redact = s => task.token ? String(s ?? '').split(task.token).join('[redacted]') : String(s ?? '');

 const bin = process.env.HERALD_OPENCODE_BIN || 'opencode';
 const env = {
  ...process.env,
  HOME: userHome,
  OPENCODE_CONFIG: configPath,
  HERALD_TOKEN: task.token,
  OPENAI_API_KEY: task.token,
  OPENAI_BASE_URL: `${task.broker}/v1/opencode`,
  TZ,
  NO_COLOR: '1',
 };

 if (task.transport === 'acp') {
  let activeSessionId = savedSession;
  let prompting = false;
  let lastMessage = '';
  let buffered = '';
  let stopping = false;
  let stderr = '';
  const flushChunk = () => {
   if (!buffered) return;
   lastMessage = buffered;
   void checkpoint('assistant/message', buffered.slice(0, MESSAGE_CHECKPOINT_CHARS));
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
  const client = createAcpClient({
   command: bin,
   args: ['acp'],
   cwd: workspace,
   env,
   mode: task.mode || 'work',
   timeoutMs: 1800000,
   onStderr: s => { stderr = (stderr + s).slice(-6000); },
   onUpdate: params => {
    if (!prompting) return; // session/load can replay the previous conversation.
    const u = params?.update || params || {};
    const kind = u.sessionUpdate || u.type;
    if (kind === 'agent_message_chunk') {
     const chunkText = u.content?.text ?? u.text ?? '';
     if (chunkText) buffered += chunkText;
    } else if (kind === 'agent_thought_chunk') {
     const t = u.content?.text ?? u.text ?? '';
     if (t) void checkpoint('assistant/thought', String(t).slice(0, CALL_CHECKPOINT_CHARS));
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
     void checkpoint('tool/call', JSON.stringify(u).slice(0, CALL_CHECKPOINT_CHARS));
    }
   },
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
   flushChunk();
   const text = (buffered || lastMessage || result?.text || '').trim();
   if (stopping) { process.exitCode = 1; return; }
   if (!text) {
    const tail = redact(stderr || (task.locale === 'en' ? `No output` : '没有输出')).slice(-1200);
    await call('/failure', {error: (task.locale === 'en' ? `OpenCode ACP returned no reply: ${tail}` : `OpenCode ACP 未返回答复：${tail}`)});
    process.exitCode = 1;
    return;
   }
   saveSessionId(sessionFile, activeSessionId);
   const schedule = readSchedule(tmp);
   await call('/result', {executor: 'opencode', text, schedule});
  } catch (e) {
   if (!stopping) {
    await call('/failure', {error: redact(e?.message || e).slice(0, 1500)}).catch(() => {});
   }
   process.exitCode = 1;
  } finally {
   await client.close();
  }
  return;
 }

 // Default: `opencode run --format json` (pass `--auto` only in work mode)
 const args = ['run', '--format', 'json'];
 if (task.mode === 'work') args.push('--auto');
 if (savedSession) args.push('--session', savedSession);
 if (task.model) args.push('--model', `herald/${task.model}`);
 args.push('--', fullPrompt);

 let stderr = '';
 let events = 0;
 let stopping = false;
 const collector = createOpenCodeCollector((kind, text) => { void checkpoint(kind, text); });
 const parser = createJsonlParser(ev => {
  events++;
  collector.push(ev);
 });

 try {
  const child = spawn(bin, args, {cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe']});
  process.on('SIGTERM', () => { stopping = true; child.kill('SIGTERM'); });
  child.stdout.on('data', chunk => parser.push(chunk));
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-6000); });
  const code = await new Promise((resolve, reject) => {
   child.once('error', reject);
   child.once('close', resolve);
  });
  parser.flush();
  const text = collector.text;
  if (stopping) {
   process.exitCode = 1;
  } else if (code !== 0 || collector.error || !text) {
   const tail = redact(collector.error || stderr || (task.locale === 'en' ? `No output` : '没有输出')).slice(-1200);
   await call('/failure', {error: (task.locale === 'en' ? `OpenCode did not finish (exit ${code}, ${events} events): ${tail}` : `OpenCode 未完成本轮（退出码 ${code}，事件 ${events}）：${tail}`)});
   process.exitCode = 1;
  } else {
   saveSessionId(sessionFile, collector.sessionId);
   const schedule = readSchedule(tmp);
   await call('/result', {executor: 'opencode', text, schedule});
  }
 } catch (e) {
  const reason = e?.code === 'ENOENT' ? (task.locale === 'en' ? `OpenCode command missing. Update the worker image.` : '未找到 OpenCode 命令，请更新 worker 镜像') : e?.message || e;
  await call('/failure', {error: redact(reason).slice(0, 1500)}).catch(() => {});
  process.exitCode = 1;
 }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await runMain();
