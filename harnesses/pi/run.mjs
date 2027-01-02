// Pi Coding Agent CLI as a Herald harness. Runs inside the task container; every model call goes through
// the control service's /v1/pi relay so no provider credential ever enters the container.
// Supports both `pi --mode rpc` (strict LF-only bidirectional JSONL) and `pi --mode json`.
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {notes} from './notes.mjs';
import {startPiMcp} from './mcp.mjs';

const CALL_CHECKPOINT_CHARS = 4000;
const MESSAGE_CHECKPOINT_CHARS = 24000;
const BROKER_RETRY_MS = 120000;

/**
 * Extract plain text from a Pi assistant message content field (string or content-block array).
 * @param {any} content
 */
function extractText(content) {
 if (typeof content === 'string') return content;
 if (!Array.isArray(content)) return '';
 return content
  .filter(block => block && (block.type === 'text' || typeof block.text === 'string'))
  .map(block => String(block.text || ''))
  .join('');
}

/**
 * Pure parser for one Pi `--mode rpc` or `--mode json` event object.
 * @param {any} e
 */
export function parsePiEvent(e) {
 if (!e || typeof e !== 'object') return {kind: 'ignored'};
 const type = String(e.type || '');
 if (type === 'response') {
  return {
   kind: 'response',
   id: e.id,
   command: e.command,
   success: e.success !== false,
   error: e.success === false ? String(e.error || 'RPC error') : undefined,
   data: e.data,
  };
 }
 if (type === 'turn_start') {
  return {kind: 'turn_start', turnIndex: e.turnIndex ?? e.index};
 }
 if (type === 'message_update') {
  const ame = e.assistantMessageEvent || {};
  if (ame.type === 'text_delta' && typeof ame.delta === 'string') {
   return {kind: 'delta', delta: ame.delta};
  }
  const full = extractText(e.message?.content ?? ame.content);
  if (full) return {kind: 'message_snapshot', text: full};
  return {kind: 'message_update'};
 }
 if (type === 'message_end' && e.message?.role === 'assistant') {
  const text = extractText(e.message.content);
  return {kind: 'message_end', text};
 }
 if (type === 'tool_execution_start') {
  return {
   kind: 'tool_start',
   tool: {
    toolCallId: e.toolCallId || e.id,
    name: e.toolName || e.name || 'tool',
    args: e.args,
   },
  };
 }
 if (type === 'tool_execution_end') {
  return {
   kind: 'tool_end',
   tool: {
    toolCallId: e.toolCallId || e.id,
    name: e.toolName || e.name || 'tool',
    result: e.result,
    isError: !!e.isError,
   },
  };
 }
 if (type === 'agent_end') {
  let finalText = '';
  if (Array.isArray(e.messages)) {
   for (let i = e.messages.length - 1; i >= 0; i--) {
    const m = e.messages[i];
    if (m?.role === 'assistant') {
     finalText = extractText(m.content);
     if (finalText) break;
    }
   }
  } else if (typeof e.text === 'string') {
   finalText = e.text;
  }
  return {kind: 'agent_end', text: finalText};
 }
 if (type === 'error' || e.error) {
  return {kind: 'error', error: String(e.error?.message || e.error || e.message || JSON.stringify(e))};
 }
 return {kind: 'other', type};
}

/**
 * Stateful collector for Pi RPC/JSON event streams.
 * @param {(kind: string, text: string) => void} [onCheckpoint]
 */
export function createPiEventCollector(onCheckpoint) {
 let turns = 0;
 let deltaBuf = '';
 let lastMessage = '';
 let finalText = '';
 let lastError = '';
 let done = false;
 const toolCalls = [];
 const responses = new Map();

 return {
  /** @param {any} event */
  push(event) {
   const parsed = parsePiEvent(event);
   switch (parsed.kind) {
    case 'response':
     if (parsed.id !== undefined) responses.set(String(parsed.id), parsed);
     if (!parsed.success && parsed.error) {
      lastError = parsed.error;
      onCheckpoint?.('error', parsed.error.slice(0, CALL_CHECKPOINT_CHARS));
     }
     break;
    case 'turn_start':
     turns++;
     deltaBuf = '';
     break;
    case 'delta':
     deltaBuf += parsed.delta;
     break;
    case 'message_snapshot':
     if (parsed.text) lastMessage = parsed.text;
     break;
    case 'message_end':
     if (parsed.text) {
      lastMessage = parsed.text;
      deltaBuf = '';
      onCheckpoint?.('assistant/message', parsed.text.slice(0, MESSAGE_CHECKPOINT_CHARS));
     }
     break;
    case 'tool_start':
     toolCalls.push(parsed.tool);
     onCheckpoint?.('tool/call', JSON.stringify({phase: 'start', ...parsed.tool}).slice(0, CALL_CHECKPOINT_CHARS));
     break;
    case 'tool_end':
     onCheckpoint?.('tool/call', JSON.stringify({phase: 'end', ...parsed.tool}).slice(0, CALL_CHECKPOINT_CHARS));
     break;
    case 'agent_end':
     done = true;
     if (parsed.text) {
      finalText = parsed.text;
      onCheckpoint?.('assistant/message', parsed.text.slice(0, MESSAGE_CHECKPOINT_CHARS));
     } else if (deltaBuf) {
      finalText = deltaBuf;
     } else if (lastMessage) {
      finalText = lastMessage;
     }
     break;
    case 'error':
     lastError = parsed.error || 'Unknown error';
     onCheckpoint?.('error', lastError.slice(0, CALL_CHECKPOINT_CHARS));
     break;
   }
   return parsed;
  },
  get turns() { return turns; },
  get done() { return done; },
  get text() { return (finalText || lastMessage || deltaBuf).trim(); },
  get error() { return lastError; },
  get toolCalls() { return toolCalls; },
  get responses() { return responses; },
 };
}

/** Dynamically load the strict LF-only JSONL parser from the shared protocol module. */
async function loadJsonlParser() {
 const modPath = process.env.HERALD_ACP_MODULE || '/opt/worker/core/protocols/acp.mjs';
 const mod = await import(pathToFileURL(modPath).href);
 return mod.createJsonlParser;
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

export async function runMain({worker = '/opt/worker', session = '/session', tmp = '/tmp', workspace = '/workspace'} = {}) {
 const {systemFor, sessionSystem} = await import(`${worker}/prompts/index.mjs`);
 const {AGENT, OWNER, TZ} = await import(`${worker}/core/profile.mjs`);
 const createJsonlParser = await loadJsonlParser();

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
 const checkpoint = (kind, text) => call('/checkpoint', {executor: 'pi', kind, text}).catch(() => {});

 const scope = /^profile-[a-f0-9]{64}$/.test(task.sessionScope) ? '/' + task.sessionScope : '';
 const home = `${session}/pi${scope}`;
 const userHome = scope ? `${home}/home` : `${session}/home`;
 const sessionFile = `${home}/session.json`;
 const sessionDir = `${home}/sessions`;
 mkdirSync(sessionDir, {recursive: true});
 mkdirSync(userHome, {recursive: true});
 writeFileSync(`${tmp}/herald-task.json`, JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});
 writeFileSync(`${session}/index.json`, JSON.stringify({
  identity: AGENT, owner: OWNER, timezone: TZ, now: new Date().toISOString(), workspace: task.space, mode: task.mode,
  executor: 'pi', audience: task.audience, chat: task.chat || null, notes: `${session}/notes.md`,
  continuity: `${session}/continuity.json`, guides: task.guides, knowledge: task.knowledge,
  mcpServers: (task.mcpServers || []).map(m => ({name: m.name, transport: m.transport || (m.url ? 'http' : 'stdio')})),
 }, null, 2));
 writeFileSync(`${session}/continuity.json`, JSON.stringify(task.continuity || {}, null, 2));
 if (!existsSync(`${session}/notes.md`)) writeFileSync(`${session}/notes.md`, (task.locale === 'en' ? `# Session notes\n\n` : '# 会话笔记\n\n'));

 const resuming = existsSync(sessionFile);
 const rules = `${systemFor(task)}\n\n${notes(task, {AGENT})}\n`;
 const {system: instructions, update} = sessionSystem(rules, `${home}/system.json`, !resuming);
 const userPrompt = update ? `${task.prompt}\n\n${update}` : task.prompt;
 const fullPrompt = resuming ? userPrompt : `${instructions}\n\n${userPrompt}`;

 const mode = task.piMode === 'json' ? 'json' : 'rpc';
 const provider = task.provider === 'anthropic' ? 'anthropic' : 'openai';
 const bin = process.env.HERALD_PI_BIN || 'pi';
 const relayBase = `${task.broker}/v1/pi`;

 // Use a dedicated provider so even models outside Pi's catalog are routed through the broker.
 // Pi expands the environment reference at request time; no token is stored in the session.
 const relay = {
  baseUrl: relayBase,
  api: provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
  apiKey: '$HERALD_TOKEN',
  models: [{id: task.model}],
 };
 writeFileSync(`${home}/models.json`, JSON.stringify({providers: {'herald-relay': relay}}), {mode: 0o600});
 const env = {
  ...process.env,
  HOME: userHome,
  PI_CODING_AGENT_DIR: home,
  HERALD_TOKEN: task.token,
  TZ,
  NO_COLOR: '1',
 };

 const args = ['--mode', mode, '--session-dir', sessionDir, '--provider', 'herald-relay'];
 if (resuming) args.push('--continue');
 if (task.model) args.push('--model', task.model);
 if (mode === 'json') args.push('-p', fullPrompt);

 let stderr = '';
 let events = 0;
 let stopping = false;
 const rpcFinished = Promise.withResolvers();
 const collector = createPiEventCollector((kind, text) => { void checkpoint(kind, text); });
 const parser = createJsonlParser(ev => {
  events++;
  const parsed = collector.push(ev);
  // Pi stays alive for further RPCs after a rejected prompt. No agent_end follows.
  if (parsed.kind === 'agent_end' || parsed.kind === 'error'
    || (parsed.kind === 'response' && parsed.id === 'prompt-1' && !parsed.success)) {
   rpcFinished.resolve();
  }
 });

 let closeMcp;
 try {
  if (task.mcpServers?.length) {
   env.HERALD_PI_MCP_SOCKET = tmp + '/herald-pi-mcp.sock';
   closeMcp = await startPiMcp(task.mcpServers, env.HERALD_PI_MCP_SOCKET, worker === '/opt/worker' ? '/opt/herald-mcp' : worker);
  }
  const child = spawn(bin, args, {
   cwd: workspace,
   env,
   stdio: [mode === 'rpc' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise((resolve, reject) => {
   child.once('error', reject);
   child.once('close', resolve);
  });
  child.stdout.on('data', chunk => parser.push(chunk));
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-6000); });
  const sendRpc = msg => {
   if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  process.on('SIGTERM', () => {
   stopping = true;
   if (mode === 'rpc') {
    sendRpc({id: 'abort-1', type: 'abort'});
    rpcFinished.resolve();
   } else {
    child.kill('SIGTERM');
   }
  });

  let stopTimer;
  if (mode === 'rpc') {
   child.stdin.on('error', err => {
    stderr = err.message;
    rpcFinished.resolve();
   });
   sendRpc({id: 'prompt-1', type: 'prompt', message: fullPrompt});
   await Promise.race([rpcFinished.promise, closed]);
   if (child.stdin.writable) child.stdin.end();
   stopTimer = setTimeout(() => child.kill('SIGKILL'), 1500).unref();
  }
  const code = await closed;
  clearTimeout(stopTimer);
  parser.flush();
  const text = collector.text;
  if (stopping) {
   process.exitCode = 1;
  } else if (collector.error || (mode === 'rpc' ? !collector.done : code !== 0) || !text) {
   const rawTail = String(collector.error || stderr || (task.locale === 'en' ? `No output` : '没有输出'));
   const tail = (task.token ? rawTail.split(task.token).join('[redacted]') : rawTail).slice(-1200);
   await call('/failure', {error: (task.locale === 'en' ? `Pi did not finish (exit ${code}, ${events} events): ${tail}` : `Pi 未完成本轮（退出码 ${code}，事件 ${events}）：${tail}`)});
   process.exitCode = 1;
  } else {
   writeFileSync(sessionFile, JSON.stringify({mode, provider, model: task.model, updated: new Date().toISOString()}, null, 2));
   let schedule = null;
   try {
    if (existsSync(`${tmp}/herald-schedule.json`)) schedule = JSON.parse(readFileSync(`${tmp}/herald-schedule.json`, 'utf8'));
   } catch {}
   await call('/result', {executor: 'pi', text, schedule});
  }
 } catch (e) {
  const rawErr = e?.code === 'ENOENT' ? (task.locale === 'en' ? `Pi command missing. Update the worker image.` : '未找到 Pi 命令，请更新 worker 镜像') : String(e?.message || e);
  const redacted = task.token ? rawErr.split(task.token).join('[redacted]') : rawErr;
  await call('/failure', {error: redacted.slice(0, 1500)}).catch(() => {});
  process.exitCode = 1;
 } finally {
  await closeMcp?.();
 }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await runMain();
