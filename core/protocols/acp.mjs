// Agent Client Protocol (ACP) v1 JSON-RPC 2.0 client over stdio, plus a strict
// LF-only JSONL framing parser (never splits on Unicode U+2028 / U+2029).
import {spawn} from 'node:child_process';

/**
 * Create a strict `\n`-only (byte `0x0a`) JSONL parser backed by a Buffer accumulator.
 * Optional trailing `\r` (`0x0d`) is stripped before UTF-8 decoding. Embedded Unicode
 * line separators (`\u2028`, `\u2029`) stay intact inside a single frame.
 *
 * @param {(message: any) => void} onMessage
 * @param {{onError?: (err: Error, rawLine: string) => void}} [opts]
 */
export function createJsonlParser(onMessage, opts = {}) {
 const {onError} = opts;
 /** @type {Buffer} */
 let buf = Buffer.alloc(0);

 const emitLine = (/** @type {Buffer} */ rawLine) => {
  const end = rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d ? rawLine.length - 1 : rawLine.length;
  if (end === 0) return;
  const text = rawLine.subarray(0, end).toString('utf8');
  if (!text.trim()) return;
  let parsed;
  try {
   parsed = JSON.parse(text);
  } catch (err) {
   if (onError) onError(/** @type {Error} */ (err), text);
   return;
  }
  onMessage(parsed);
 };

 return {
  /** @param {Buffer | Uint8Array | string} chunk */
  push(chunk) {
   const part = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
   if (part.length === 0) return;
   buf = buf.length === 0 ? part : Buffer.concat([buf, part]);
   let nl;
   while ((nl = buf.indexOf(0x0a)) >= 0) {
    emitLine(buf.subarray(0, nl));
    buf = buf.subarray(nl + 1);
   }
  },
  flush() {
   if (buf.length === 0) return;
   const rest = buf;
   buf = Buffer.alloc(0);
   emitLine(rest);
  },
  reset() {
   buf = Buffer.alloc(0);
  },
 };
}

/**
 * Default permission policy for ACP `session/request_permission`.
 * - `work` mode: allow once (fallback: allow always, then first non-reject option, else cancel).
 * - `qa` mode: reject once (fallback: reject always, else cancel).
 *
 * @param {any} params
 * @param {'work' | 'qa' | string} [mode]
 */
export function defaultPermission(params, mode = 'work') {
 const options = Array.isArray(params?.options) ? params.options : [];
 const pick = (/** @type {(o: any) => boolean} */ pred) => options.find(o => o && typeof o.optionId === 'string' && pred(o));
 if (mode === 'qa') {
  const chosen = pick(o => o.kind === 'reject_once') || pick(o => o.kind === 'reject_always');
  if (chosen) return {outcome: {outcome: 'selected', optionId: chosen.optionId}};
  return {outcome: {outcome: 'cancelled'}};
 }
 const chosen = pick(o => o.kind === 'allow_once')
  || pick(o => o.kind === 'allow_always')
  || pick(o => !String(o.kind || '').startsWith('reject'));
 if (chosen) return {outcome: {outcome: 'selected', optionId: chosen.optionId}};
 return {outcome: {outcome: 'cancelled'}};
}

/**
 * Normalize a prompt value into ACP content blocks.
 * @param {string | Array<any>} prompt
 */
function normalizePromptBlocks(prompt) {
 if (Array.isArray(prompt)) return prompt;
 return [{type: 'text', text: String(prompt ?? '')}];
}

/**
 * Normalize an MCP servers list into ACP v1 `mcpServers` entries.
 * @param {Array<any> | undefined} servers
 */
function normalizeMcpServers(servers, capabilities) {
 if (!Array.isArray(servers)) return [];
 // ACP requires stdio. Remote transports are optional and negotiated on initialize.
 return servers.filter(s => {
  if (!s?.url) return true;
  return capabilities?.[s.transport === 'sse' || s.type === 'sse' ? 'sse' : 'http'] === true;
 }).map(s => {
  if (!s || typeof s !== 'object') return s;
  if (s.url) {
   const headers = Array.isArray(s.headers)
    ? s.headers
    : Object.entries(s.headers || {}).map(([name, value]) => ({name, value: String(value)}));
   return {type: s.transport === 'sse' ? 'sse' : (s.type || 'http'), name: s.name, url: s.url, headers};
  }
  const env = Array.isArray(s.env)
   ? s.env
   : Object.entries(s.env || {}).map(([name, value]) => ({name, value: String(value)}));
  return {name: s.name, command: s.command, args: Array.isArray(s.args) ? s.args : [], env};
 });
}

/**
 * Create an ACP v1 JSON-RPC 2.0 client over stdio.
 *
 * @param {{
 *   command: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   onUpdate?: (params: any) => void,
 *   onPermission?: (params: any) => any | Promise<any>,
 *   onStderr?: (chunk: string) => void,
 *   onProtocolError?: (err: Error, rawLine: string) => void,
 *   timeoutMs?: number,
 *   mode?: string,
 *   spawnImpl?: typeof spawn,
 * }} opts
 */
export function createAcpClient(opts) {
 const {
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  onUpdate,
  onPermission,
  onStderr,
  onProtocolError,
  timeoutMs = 120000,
  mode = 'work',
  spawnImpl = spawn,
 } = opts;

 if (!command || typeof command !== 'string') {
  throw new Error('ACP client requires a command string');
 }

 const child = spawnImpl(command, args, {
  cwd,
  env,
  stdio: ['pipe', 'pipe', 'pipe'],
 });

 let nextId = 1;
 let closed = false;
 let exitedFlag = false;
 /** @type {Map<number, {resolve: (v: any) => void, reject: (e: Error) => void, cleanup: () => void}>} */
 const pending = new Map();

 const failAllPending = (/** @type {Error} */ err) => {
  for (const [id, entry] of pending) {
   pending.delete(id);
   entry.cleanup();
   entry.reject(err);
  }
 };

 /** @param {any} msg */
 const writeMessage = msg => {
  if (closed || !child.stdin || child.stdin.destroyed) {
   throw new Error('ACP stdin is closed');
  }
  child.stdin.write(`${JSON.stringify(msg)}\n`);
 };

 /** @param {any} msg */
 const handleMessage = msg => {
  if (!msg || typeof msg !== 'object') return;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
  const hasMethod = typeof msg.method === 'string';

  // Response to an outgoing request.
  if (hasId && !hasMethod) {
   const entry = pending.get(Number(msg.id));
   if (!entry) return;
   pending.delete(Number(msg.id));
   entry.cleanup();
   if (msg.error) {
    const e = new Error(String(msg.error.message || `ACP error ${msg.error.code ?? ''}`).trim());
    /** @type {any} */ (e).code = msg.error.code;
    /** @type {any} */ (e).data = msg.error.data;
    entry.reject(e);
   } else {
    entry.resolve(msg.result);
   }
   return;
  }

  // Incoming notification from agent.
  if (!hasId && hasMethod) {
   if (msg.method === 'session/update' && onUpdate) {
    try { onUpdate(msg.params); } catch { /* Listener errors must not break the framing loop. */ }
   }
   return;
  }

  // Incoming request from agent (e.g. session/request_permission).
  if (hasId && hasMethod) {
   if (msg.method === 'session/request_permission') {
    Promise.resolve()
     .then(() => onPermission ? onPermission(msg.params) : defaultPermission(msg.params, mode))
     .then(result => {
      if (!closed && child.stdin && !child.stdin.destroyed) {
       writeMessage({jsonrpc: '2.0', id: msg.id, result: result ?? {outcome: {outcome: 'cancelled'}}});
      }
     })
     .catch(err => {
      if (!closed && child.stdin && !child.stdin.destroyed) {
       writeMessage({jsonrpc: '2.0', id: msg.id, error: {code: -32000, message: String(err?.message || err)}});
      }
     });
    return;
   }
   if (!closed && child.stdin && !child.stdin.destroyed) {
    try {
     writeMessage({jsonrpc: '2.0', id: msg.id, error: {code: -32601, message: `Method not found: ${msg.method}`}});
    } catch { /* ignore */ }
   }
  }
 };

 const parser = createJsonlParser(handleMessage, {onError: onProtocolError});

 child.stdout?.on('data', chunk => parser.push(chunk));
 child.stderr?.on('data', chunk => {
  if (onStderr) onStderr(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
 });

 const exited = new Promise(resolve => {
  child.once('error', err => {
   exitedFlag = true;
   failAllPending(err instanceof Error ? err : new Error(String(err)));
   resolve({code: null, signal: null, error: err});
  });
  child.once('close', (code, signal) => {
   exitedFlag = true;
   parser.flush();
   failAllPending(new Error(`ACP process exited (code=${code}, signal=${signal})`));
   resolve({code, signal});
  });
 });

 /**
  * @param {string} method
  * @param {any} [params]
  * @param {{timeoutMs?: number, signal?: AbortSignal}} [reqOpts]
  */
 const request = (method, params = {}, reqOpts = {}) => new Promise((resolve, reject) => {
  if (closed || exitedFlag) {
   return reject(new Error(`ACP client closed before ${method}`));
  }
  const id = nextId++;
  const limit = reqOpts.timeoutMs !== undefined ? reqOpts.timeoutMs : timeoutMs;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;

  const onAbort = () => {
   if (!pending.has(id)) return;
   pending.delete(id);
   cleanup();
   reject(Object.assign(new Error(`ACP request aborted: ${method}`), {name: 'AbortError'}));
  };

  const cleanup = () => {
   if (timer) { clearTimeout(timer); timer = null; }
   if (reqOpts.signal) reqOpts.signal.removeEventListener('abort', onAbort);
  };

  if (reqOpts.signal) {
   if (reqOpts.signal.aborted) {
    return reject(Object.assign(new Error(`ACP request aborted: ${method}`), {name: 'AbortError'}));
   }
   reqOpts.signal.addEventListener('abort', onAbort, {once: true});
  }

  if (Number.isFinite(limit) && limit > 0) {
   timer = setTimeout(() => {
    if (!pending.has(id)) return;
    pending.delete(id);
    cleanup();
    reject(new Error(`ACP request timed out after ${limit}ms: ${method}`));
   }, limit);
   if (typeof timer.unref === 'function') timer.unref();
  }

  pending.set(id, {resolve, reject, cleanup});
  try {
   writeMessage({jsonrpc: '2.0', id, method, params});
  } catch (err) {
   pending.delete(id);
   cleanup();
   reject(err);
  }
 });

 /** @param {string} method @param {any} [params] */
 const notify = (method, params = {}) => {
  if (closed || exitedFlag) return;
  writeMessage({jsonrpc: '2.0', method, params});
 };

 let mcpCapabilities;
 return {
  get pid() { return child.pid; },
  exited,
  request,
  notify,

  /**
   * @param {{name?: string, version?: string}} [clientInfo]
   * @param {{protocolVersion?: number, clientCapabilities?: Record<string, any>, timeoutMs?: number, signal?: AbortSignal}} [initOpts]
   */
  async initialize(clientInfo = {name: 'herald', version: '0.2.2'}, initOpts = {}) {
   const {protocolVersion = 1, clientCapabilities = {}, timeoutMs: t, signal} = initOpts;
   const result = await request('initialize', {protocolVersion, clientCapabilities, clientInfo}, {timeoutMs: t, signal});
   mcpCapabilities = result?.agentCapabilities?.mcpCapabilities;
   return result;
  },

  /**
   * @param {{cwd?: string, mcpServers?: Array<any>, timeoutMs?: number, signal?: AbortSignal}} [params]
   */
  newSession(params = {}) {
   const {cwd: sessionCwd = cwd, mcpServers = [], timeoutMs: t, signal} = params;
   return request('session/new', {cwd: sessionCwd, mcpServers: normalizeMcpServers(mcpServers, mcpCapabilities)}, {timeoutMs: t, signal});
  },

  /**
   * @param {{sessionId: string, cwd?: string, mcpServers?: Array<any>, timeoutMs?: number, signal?: AbortSignal}} params
   */
  loadSession(params) {
   const {sessionId, cwd: sessionCwd = cwd, mcpServers = [], timeoutMs: t, signal} = params;
   return request('session/load', {sessionId, cwd: sessionCwd, mcpServers: normalizeMcpServers(mcpServers, mcpCapabilities)}, {timeoutMs: t, signal});
  },

  /**
   * @param {{sessionId: string, prompt: string | Array<any>, timeoutMs?: number, signal?: AbortSignal}} params
   */
  prompt(params) {
   const {sessionId, prompt, timeoutMs: t, signal} = params;
   return request('session/prompt', {sessionId, prompt: normalizePromptBlocks(prompt)}, {timeoutMs: t, signal});
  },

  /** @param {string} sessionId */
  cancel(sessionId) {
   notify('session/cancel', {sessionId});
  },

  /** @param {{graceMs?: number}} [closeOpts] */
  async close(closeOpts = {}) {
   const graceMs = closeOpts.graceMs ?? 2000;
   if (closed) {
    await exited;
    return;
   }
   closed = true;
   failAllPending(new Error('ACP client closed'));
   try { child.stdin?.end(); } catch { /* ignore */ }
   if (exitedFlag) {
    await exited;
    return;
   }
   try { child.kill('SIGTERM'); } catch { /* ignore */ }
   let killTimer = null;
   await Promise.race([
    exited,
    new Promise(resolve => {
     killTimer = setTimeout(() => {
      if (!exitedFlag) {
       try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      resolve(undefined);
     }, graceMs);
     if (typeof killTimer.unref === 'function') killTimer.unref();
    }),
   ]);
   if (killTimer) clearTimeout(killTimer);
   await exited;
  },
 };
}
