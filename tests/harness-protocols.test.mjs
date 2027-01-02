// Harness transport and protocol coverage:
// - strict LF-only JSONL framing (preserving embedded U+2028 / U+2029 and split UTF-8 chunks)
// - ACP v1 JSON-RPC 2.0 client end-to-end against a real mock Node subprocess
// - OpenCode `run --format json` parser & collector
// - Pi `--mode rpc` parser & collector
// - loadHarnesses() discovery for opencode, pi, and acp
// - openai-relay SSRF/traversal validation and SSE usage settlement
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const tmpDir = mkdtempSync(join(tmpdir(), 'herald-nextgen-'));
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN'});
process.env.HERALD_DATA = tmpDir;
process.env.HERALD_KEY = join(tmpDir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
test.after(() => rmSync(tmpDir, {recursive: true, force: true}));

const {createJsonlParser, createAcpClient, defaultPermission} = await import('../core/protocols/acp.mjs');
const {
 validateUpstreamBaseUrl,
 resolveUpstreamUrl,
 extractUsageFromEvent,
 detectProtocol,
 createModelRelay,
} = await import('../core/protocols/model-relay.ts');
const {parseOpenCodeEvent, createOpenCodeCollector, buildOpenCodeConfig} = await import('../harnesses/opencode/run.mjs');
const {parsePiEvent, createPiEventCollector} = await import('../harnesses/pi/run.mjs');
const {createAcpUpdateHandler} = await import('../harnesses/acp/run.mjs');

test('createJsonlParser strictly frames on LF only and preserves U+2028/U+2029 and split UTF-8', () => {
 const received = [];
 const errors = [];
 const parser = createJsonlParser(m => received.push(m), {onError: (e, raw) => errors.push({e, raw})});

 const payload1 = {type: 'msg', text: 'hello\u2028world\u2029end'};
 const payload2 = {type: 'cjk', text: '你好世界🚀'};
 // Emit raw UTF-8 containing literal U+2028 and U+2029 bytes (NOT escaped) inside JSON strings.
 const raw1 = Buffer.from(`{"type":"msg","text":"hello\u2028world\u2029end"}\r\n`, 'utf8');
 const raw2 = Buffer.from(`${JSON.stringify(payload2)}\n`, 'utf8');
 const combined = Buffer.concat([raw1, Buffer.from('\n'), raw2]);

 // Feed in tiny 3-byte chunks to split multi-byte UTF-8 and U+2028/U+2029 sequences.
 for (let i = 0; i < combined.length; i += 3) {
  parser.push(combined.subarray(i, i + 3));
 }
 parser.flush();

 assert.equal(errors.length, 0);
 assert.equal(received.length, 2);
 assert.deepEqual(received[0], payload1);
 assert.deepEqual(received[1], payload2);

 // Also verify malformed line triggers onError without breaking subsequent frames.
 parser.push('not-json\n{"ok":true}\n');
 assert.equal(errors.length, 1);
 assert.deepEqual(received[2], {ok: true});
});

test('defaultPermission honors work and qa modes', () => {
 const options = [
  {optionId: 'allow-1', kind: 'allow_once', name: 'Allow once'},
  {optionId: 'reject-1', kind: 'reject_once', name: 'Reject once'},
 ];
 assert.deepEqual(defaultPermission({options}, 'work'), {outcome: {outcome: 'selected', optionId: 'allow-1'}});
 assert.deepEqual(defaultPermission({options}, 'qa'), {outcome: {outcome: 'selected', optionId: 'reject-1'}});
 assert.deepEqual(defaultPermission({options: []}, 'qa'), {outcome: {outcome: 'cancelled'}});
});

test('createAcpClient end-to-end against mock ACP v1 subprocess', async () => {
 const mockAgentPath = join(tmpDir, 'mock-acp-agent.mjs');
 writeFileSync(mockAgentPath, `
let buf = Buffer.alloc(0);
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let permWaiter = null;
let lastCancelled = null;

function handle(msg) {
 if (msg.id && !msg.method && permWaiter && msg.id === permWaiter.id) {
  const fn = permWaiter.resolve;
  permWaiter = null;
  fn(msg.result);
  return;
 }
 if (msg.method === 'initialize') {
  send({jsonrpc: '2.0', id: msg.id, result: {protocolVersion: 1, agentCapabilities: {loadSession: true}, agentInfo: {name: 'mock', version: '1.0.0'}}});
  return;
 }
 if (msg.method === 'session/new') {
  send({jsonrpc: '2.0', id: msg.id, result: {sessionId: 'sess-mock-1'}});
  return;
 }
 if (msg.method === 'session/load') {
  send({jsonrpc: '2.0', id: msg.id, result: {sessionId: msg.params.sessionId}});
  return;
 }
 if (msg.method === 'session/cancel') {
  lastCancelled = msg.params.sessionId;
  send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: msg.params.sessionId, update: {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'cancelled:' + lastCancelled}}}});
  return;
 }
 if (msg.method === 'session/prompt') {
  const sid = msg.params.sessionId;
  const promptText = msg.params.prompt?.[0]?.text || '';
  if (promptText === 'WAIT_FOR_CANCEL') {
   // Wait until session/cancel arrives, then reply stopped.
   const timer = setInterval(() => {
    if (lastCancelled === sid) {
     clearInterval(timer);
     send({jsonrpc: '2.0', id: msg.id, result: {stopReason: 'cancelled'}});
    }
   }, 10);
   return;
  }
  send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'thinking'}}}});
  send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', status: 'in_progress'}}});
  const permId = 9001;
  permWaiter = {
   id: permId,
   resolve(result) {
    const decision = result?.outcome?.optionId || result?.outcome?.outcome || 'unknown';
    send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed'}}});
    // Include literal U+2028 / U+2029 inside JSON string to verify strict LF framing over stdio.
    process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"' + sid + '","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"perm=' + decision + '\\u2028ok\\u2029done"}}}}\\n');
    send({jsonrpc: '2.0', id: msg.id, result: {stopReason: 'end_turn'}});
   },
  };
  send({
   jsonrpc: '2.0',
   id: permId,
   method: 'session/request_permission',
   params: {
    sessionId: sid,
    toolCall: {toolCallId: 'tc-1', title: 'read_file'},
    options: [
     {optionId: 'allow-once', kind: 'allow_once', name: 'Allow'},
     {optionId: 'reject-once', kind: 'reject_once', name: 'Reject'},
    ],
   },
  });
 }
}

process.stdin.on('data', chunk => {
 buf = Buffer.concat([buf, chunk]);
 let nl;
 while ((nl = buf.indexOf(0x0a)) >= 0) {
  const line = buf.subarray(0, nl).toString('utf8').replace(/\\r$/, '');
  buf = buf.subarray(nl + 1);
  if (line.trim()) handle(JSON.parse(line));
 }
});
`);

 // Work mode: should auto-select allow-once.
 const updates = [];
 const checkpoints = [];
 const handler = createAcpUpdateHandler((kind, text) => checkpoints.push({kind, text}));
 const client = createAcpClient({
  command: process.execPath,
  args: [mockAgentPath],
  mode: 'work',
  timeoutMs: 5000,
  onUpdate: params => {
   updates.push(params);
   handler.onUpdate(params);
  },
 });

 try {
  const init = await client.initialize({name: 'test', version: '0.2.0'});
  assert.equal(init.protocolVersion, 1);
  assert.equal(init.agentInfo.name, 'mock');

  const sess = await client.newSession({cwd: tmpDir, mcpServers: [{name: 'herald', command: 'node', args: ['srv.mjs'], env: {A: '1'}}]});
  assert.equal(sess.sessionId, 'sess-mock-1');

  const promptRes = await client.prompt({sessionId: sess.sessionId, prompt: 'hello'});
  assert.equal(promptRes.stopReason, 'end_turn');
  handler.flush();

  assert.equal(handler.text, 'perm=allow-once\u2028ok\u2029done');
  assert.equal(handler.thought, 'thinking');
  assert.equal(handler.toolCalls.length, 2);
  assert.ok(checkpoints.some(c => c.kind === 'assistant/message'));

  // Test cancel notification.
  const pendingPrompt = client.prompt({sessionId: sess.sessionId, prompt: 'WAIT_FOR_CANCEL'});
  setTimeout(() => client.cancel(sess.sessionId), 30);
  const cancelRes = await pendingPrompt;
  assert.equal(cancelRes.stopReason, 'cancelled');
  assert.ok(updates.some(u => u.update?.content?.text === 'cancelled:sess-mock-1'));
 } finally {
  await client.close();
 }

 // QA mode: should select reject-once.
 let qaText = '';
 const qaClient = createAcpClient({
  command: process.execPath,
  args: [mockAgentPath],
  mode: 'qa',
  timeoutMs: 5000,
  onUpdate: params => {
   if (params?.update?.sessionUpdate === 'agent_message_chunk') qaText += params.update.content.text;
  },
 });
 try {
  await qaClient.initialize();
  const sess = await qaClient.loadSession({sessionId: 'sess-mock-qa', cwd: tmpDir});
  assert.equal(sess.sessionId, 'sess-mock-qa');
  await qaClient.prompt({sessionId: 'sess-mock-qa', prompt: 'hello'});
  assert.equal(qaText, 'perm=reject-once\u2028ok\u2029done');
 } finally {
  await qaClient.close();
 }
});

test('OpenCode run --format json parser and collector handle NDJSON with U+2028/U+2029', () => {
 const checkpoints = [];
 const collector = createOpenCodeCollector((kind, text) => checkpoints.push({kind, text}));
 const parser = createJsonlParser(ev => collector.push(ev));

 const lines = [
  {type: 'tool_use', sessionID: 'oc-1', part: {tool: 'bash', callID: 'c1', state: {input: {cmd: 'ls'}, output: 'ok'}}},
  {type: 'text_delta', sessionID: 'oc-1', part: {delta: 'partial '}},
  {type: 'text', sessionID: 'oc-1', part: {text: 'line1\u2028line2\u2029line3'}},
  {type: 'step_finish', sessionID: 'oc-1'},
 ];
 for (const l of lines) parser.push(`${JSON.stringify(l)}\n`);
 parser.flush();

 assert.equal(collector.sessionId, 'oc-1');
 assert.equal(collector.text, 'line1\u2028line2\u2029line3');
 assert.equal(collector.tools.length, 1);
 assert.equal(collector.tools[0].name, 'bash');
 assert.equal(parseOpenCodeEvent({type: 'error', error: {message: 'boom'}}).kind, 'error');
 assert.ok(checkpoints.some(c => c.kind === 'tool/call'));
 assert.ok(checkpoints.some(c => c.kind === 'assistant/message'));

 const cfg = buildOpenCodeConfig({broker: 'http://127.0.0.1:9999', token: 'tok', model: 'gpt-5'});
 assert.equal(cfg.provider.herald.options.baseURL, 'http://127.0.0.1:9999/v1/opencode');
 assert.equal(cfg.mcp.herald.command[1], '/opt/herald-mcp/core/mcp/server.mjs');
});

test('Pi --mode rpc parser and collector handle full turn lifecycle', () => {
 const checkpoints = [];
 const collector = createPiEventCollector((kind, text) => checkpoints.push({kind, text}));
 const parser = createJsonlParser(ev => collector.push(ev));

 const events = [
  {type: 'response', id: 'prompt-1', command: 'prompt', success: true},
  {type: 'turn_start', turnIndex: 0},
  {type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: {path: 'a.txt'}},
  {type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: 'content', isError: false},
  {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Hello '}},
  {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Pi\u2028!'}},
  {type: 'agent_end', messages: [{role: 'assistant', content: [{type: 'text', text: 'Hello Pi\u2028!'}]}]},
 ];
 for (const ev of events) parser.push(`${JSON.stringify(ev)}\n`);
 parser.flush();

 assert.equal(collector.turns, 1);
 assert.equal(collector.done, true);
 assert.equal(collector.text, 'Hello Pi\u2028!');
 assert.equal(collector.toolCalls.length, 1);
 assert.equal(collector.responses.get('prompt-1')?.success, true);
 assert.ok(checkpoints.some(c => c.kind === 'tool/call'));
 assert.ok(checkpoints.some(c => c.kind === 'assistant/message'));
 assert.equal(parsePiEvent({type: 'response', id: 'x', success: false, error: 'denied'}).error, 'denied');
});

test('loadHarnesses discovers opencode, pi, and acp cleanly', async () => {
 const {loadHarnesses, harnesses} = await import('../core/harness-registry.ts');
 await loadHarnesses();

 for (const id of ['opencode', 'pi', 'acp']) {
  const h = harnesses.get(id);
  assert.ok(h, `expected harness ${id} to be loaded`);
  assert.equal(h.id, id);
  assert.equal(h.launch.where, 'container');
  assert.equal(h.launch.runner, 'run.mjs');
  const r = h.ready();
  assert.equal(r.ok, false);
  assert.ok(r.reason && r.reason.length > 0);
 }
 assert.deepEqual(harnesses.get('opencode').relayRoutes, ['/v1/opencode/']);
 assert.deepEqual(harnesses.get('pi').relayRoutes, ['/v1/pi/']);
 assert.deepEqual(harnesses.get('acp').relayRoutes, ['/v1/acp/']);
});

test('openai-relay validates upstream URLs, blocks SSRF/traversal, and settles SSE usage', async () => {
 // Allowed
 assert.equal(validateUpstreamBaseUrl('https://api.openai.com/v1').origin, 'https://api.openai.com');
 assert.equal(validateUpstreamBaseUrl('http://127.0.0.1:8080/v1').origin, 'http://127.0.0.1:8080');
 assert.equal(validateUpstreamBaseUrl('http://localhost:3000').origin, 'http://localhost:3000');
 assert.equal(validateUpstreamBaseUrl('http://[::1]:4000').origin, 'http://[::1]:4000');

 // Rejected
 for (const bad of [
  '',
  'http://169.254.169.254/latest/meta-data',
  'http://api.openai.com/v1',
  'https://user:pass@api.openai.com/v1',
  'https://api.openai.com/../secret',
  'https://api.openai.com/%2e%2e/secret',
  'https://api.openai.com/%5cfoo',
  'https://api.openai.com/foo\\bar',
  'https://api.openai.com/foo\0bar',
  'file:///etc/passwd',
 ]) {
  assert.throws(() => validateUpstreamBaseUrl(bad), `expected ${JSON.stringify(bad)} to be rejected`);
 }

 // Path resolution + /v1 dedup + traversal rejection
 assert.equal(resolveUpstreamUrl('https://api.openai.com/v1', '/chat/completions'), 'https://api.openai.com/v1/chat/completions');
 assert.equal(resolveUpstreamUrl('https://api.openai.com', '/v1/responses'), 'https://api.openai.com/v1/responses');
 assert.equal(resolveUpstreamUrl('https://api.anthropic.com', '/messages'), 'https://api.anthropic.com/v1/messages');
 assert.equal(resolveUpstreamUrl('https://api.openai.com/v1', '/v1/chat/completions'), 'https://api.openai.com/v1/chat/completions');
 for (const badPath of ['/../admin', '/%2e%2e/admin', '/%5cfoo', '/foo\\bar', '/foo?bar=1', 'https://evil.com/steal', '/a@b']) {
  assert.throws(() => resolveUpstreamUrl('https://api.openai.com/v1', badPath), `expected path ${JSON.stringify(badPath)} to be rejected`);
 }

 // Protocol detection & usage extraction
 assert.equal(detectProtocol('/responses'), 'responses');
 assert.equal(detectProtocol('/messages'), 'messages');
 assert.equal(detectProtocol('/chat/completions'), 'chat_completions');
 assert.deepEqual(
  extractUsageFromEvent('chat_completions', {usage: {prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: {cached_tokens: 20}}}),
  {input_tokens: 100, output_tokens: 50, cached_tokens: 20},
 );
 assert.deepEqual(
  extractUsageFromEvent('messages', {message: {usage: {input_tokens: 80, cache_read_input_tokens: 30}}}),
  {input_tokens: 80, cached_tokens: 30},
 );

 // Streaming relay end-to-end with stub DB & mock fetch
 const rows = new Map();
 const stubDb = {
  prepare(sql) {
   return {
    run(...args) {
     if (sql.startsWith('INSERT INTO usage')) {
      rows.set(args[0], {id: args[0], status: args[6], cost: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0});
     } else if (sql.includes("status='settled'")) {
      const [cost, input_tokens, output_tokens, cached_tokens, id] = args;
      const r = rows.get(id);
      if (r) Object.assign(r, {status: 'settled', cost, input_tokens, output_tokens, cached_tokens});
     } else if (sql.includes("status='rejected'")) {
      const r = rows.get(args[0]);
      if (r) r.status = 'rejected';
     }
    },
   };
  },
 };
 let cleared = false;
 const makeReply = () => {
  const res = {statusCode: 200, headers: {}, body: null};
  return {
   res,
   code(c) { res.statusCode = c; return this; },
   header(k, v) { res.headers[k] = v; return this; },
   async send(b) {
    if (b && typeof b.on === 'function') {
     let out = '';
     for await (const chunk of b) out += chunk.toString('utf8');
     res.body = out;
    } else {
     res.body = b;
    }
    return res;
   },
  };
 };

 const ssePayload = [
  'event: response.completed',
  'data: {"type":"response.completed","response":{"usage":{"input_tokens":1000,"output_tokens":500,"input_tokens_details":{"cached_tokens":200}}}}',
  '',
  '',
 ].join('\n');
 const relay = createModelRelay({
  id: 'opencode',
  db: stubDb,
  getConfig: () => ({endpoint: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-5', inputPrice: 2, outputPrice: 10, cachePrice: 0.5, currency: 'USD'}),
  monthKey: () => '2026-12',
  now: () => '2026-12-29T00:00:00Z',
  clearHarnessDown: () => { cleared = true; },
  keyRefused: () => {},
  fetchImpl: async () => new Response(new ReadableStream({
   start(controller) {
    controller.enqueue(Buffer.from(ssePayload, 'utf8'));
    controller.close();
   },
  }), {status: 200, headers: {'content-type': 'text/event-stream'}}),
 });

 const reply = makeReply();
 const out = await relay.handle(
  {body: {input: 'hi'}, headers: {}},
  reply,
  {task_id: 't1', space_id: 'private', task: {executor: 'opencode'}},
  '/responses',
 );
 assert.equal(out.statusCode, 200);
 assert.equal(cleared, true);
 const settled = [...rows.values()][0];
 assert.equal(settled.status, 'settled');
 assert.equal(settled.input_tokens, 1000);
 assert.equal(settled.output_tokens, 500);
 assert.equal(settled.cached_tokens, 200);
 // fresh=800 * 2 + cached=200 * 0.5 + output=500 * 10 = 1600 + 100 + 5000 = 6700 / 1e6 = 0.0067
 assert.ok(Math.abs(settled.cost - 0.0067) < 1e-12);
});

test('model-relay supports Gemini streaming, key ring cooldown failover, semaphore, 429 fail-fast, and atomic budgets', async () => {
 const {
  createModelRelay: createUniversalRelay,
  keyRing,
  keyHash,
  isKeyExhausted,
  isConcurrencyLimit,
  createSemaphore,
 } = await import('../core/protocols/model-relay.ts');

 // 1) Key ring helpers
 assert.deepEqual(keyRing({apiKey: 'k1', fallbackKeys: 'k2, k3\nk1\nk4'}), ['k1', 'k2', 'k3', 'k4']);
 assert.equal(isKeyExhausted(401, ''), true);
 assert.equal(isKeyExhausted(402, ''), true);
 assert.equal(isKeyExhausted(429, 'insufficient quota'), true);
 assert.equal(isKeyExhausted(429, 'concurrency_limit_exceeded'), false);
 assert.equal(isConcurrencyLimit('concurrency_limit_exceeded'), true);

 // 2) Gemini URL resolution (strips client ?key=, preserves ?alt=sse, keeps /v1beta)
 assert.equal(detectProtocol('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=tok'), 'gemini');
 assert.equal(
  resolveUpstreamUrl('https://generativelanguage.googleapis.com', '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=tok', 'gemini'),
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
 );
 assert.deepEqual(
  extractUsageFromEvent('gemini', {usageMetadata: {promptTokenCount: 200, candidatesTokenCount: 80, thoughtsTokenCount: 20, cachedContentTokenCount: 50}}),
  {input_tokens: 200, output_tokens: 100, reasoning_tokens: 20, cached_tokens: 50, cache_write_tokens: undefined},
 );

 const makeReply = () => {
  const res = {statusCode: 200, headers: {}, body: null};
  return {
   res,
   code(c) { res.statusCode = c; return this; },
   header(k, v) { res.headers[k] = v; return this; },
   async send(b) {
    if (b && typeof b.on === 'function') {
     let out = '';
     for await (const chunk of b) out += chunk.toString('utf8');
     res.body = out;
    } else {
     res.body = b;
    }
    return res;
   },
  };
 };

 const makeStubDb = () => {
  const rows = new Map();
  let inTx = false;
  let snapshot = null;
  const db = {
   get isTransaction() { return inTx; },
   exec(sql) {
    if (sql.startsWith('BEGIN')) { inTx = true; snapshot = new Map([...rows].map(([k, v]) => [k, {...v}])); }
    else if (sql === 'COMMIT') { inTx = false; snapshot = null; }
    else if (sql === 'ROLLBACK') { inTx = false; if (snapshot) { rows.clear(); for (const [k, v] of snapshot) rows.set(k, v); snapshot = null; } }
   },
   prepare(sql) {
    return {
     get(...args) {
      if (sql.includes('space_id=?')) {
       const [provider, month, space, currency] = args;
       let total = 0;
       for (const r of rows.values()) if (r.provider === provider && r.month === month && r.space_id === space && r.currency === currency) total += r.cost + r.reserved;
       return {total};
      }
      const [provider, month, currency] = args;
      let total = 0;
      for (const r of rows.values()) if (r.provider === provider && r.month === month && r.currency === currency) total += r.cost + r.reserved;
      return {total};
     },
     run(...args) {
      if (sql.startsWith('INSERT INTO usage')) {
       const [id, task_id, space_id, provider, month, reserved, status, created, currency] = args;
       rows.set(id, {id, task_id, space_id, provider, month, reserved, cost: 0, status, created, currency, input_tokens: 0, output_tokens: 0, cached_tokens: 0});
      } else if (sql.includes("status='settled'")) {
       const [cost, input_tokens, output_tokens, cached_tokens, id] = args;
       const r = rows.get(id);
       if (r) Object.assign(r, {reserved: 0, cost, input_tokens, output_tokens, cached_tokens, status: 'settled'});
      } else if (sql.includes("status='rejected'")) {
       const r = rows.get(args[0]);
       if (r) Object.assign(r, {reserved: 0, status: 'rejected'});
      }
     },
    };
   },
   rows,
  };
  return db;
 };

 // 3) Key Ring cooldown failover + Gemini SSE + adjustRequest
 const db1 = makeStubDb();
 const settings = new Map();
 const calls = [];
 const events = [];
 const geminiSse = 'data: {"usageMetadata":{"promptTokenCount":1000,"candidatesTokenCount":200,"thoughtsTokenCount":50,"cachedContentTokenCount":300}}\n\n';
 const relay1 = createUniversalRelay({
  id: 'opencode',
  db: db1,
  getConfig: () => ({
   endpoint: 'https://generativelanguage.googleapis.com',
   apiKey: 'secret-key-1',
   fallbackKeys: ['secret-key-2'],
   inputPrice: 2,
   cachePrice: 0.5,
   outputPrice: 10,
   currency: 'USD',
  }),
  monthKey: () => '2026-12',
  now: () => '2026-12-29T00:00:00Z',
  clearHarnessDown: () => {},
  keyRefused: () => {},
  event: (k, m) => events.push({k, m}),
  getSetting: (k, d) => settings.has(k) ? settings.get(k) : d,
  setSetting: (k, v) => settings.set(k, v),
  adjustRequest: (body) => { body.injected = true; },
  fetchImpl: async (url, init) => {
   calls.push({url, headers: init.headers, body: JSON.parse(init.body)});
   if (init.headers['x-goog-api-key'] === 'secret-key-1') {
    return new Response('{"error":"quota exceeded"}', {status: 429, headers: {'content-type': 'application/json'}});
   }
   return new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from(geminiSse, 'utf8')); c.close(); },
   }), {status: 200, headers: {'content-type': 'text/event-stream'}});
  },
 });

 const out1 = await relay1.handle(
  {body: {contents: []}, headers: {}},
  makeReply(),
  {task_id: 't1', space_id: 'private', task: {executor: 'opencode'}},
  '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=task-tok',
 );
 assert.equal(out1.statusCode, 200);
 assert.equal(calls.length, 2);
 assert.equal(calls[0].body.injected, true);
 assert.equal(calls[0].url.includes('task-tok'), false);
 assert.equal(calls[1].headers['x-goog-api-key'], 'secret-key-2');
 // Cooldown persisted by hash only, never raw key
 const storedCooldowns = settings.get('relayKeyCooldowns:opencode');
 assert.ok(storedCooldowns[keyHash('secret-key-1')]);
 assert.equal(JSON.stringify(storedCooldowns).includes('secret-key-1'), false);
 assert.equal(events.some(e => e.m.includes('Key #1') && e.m.includes('Key #2')), true);
 // fresh=700*2 + cached=300*0.5 + out=250*10 = 1400 + 150 + 2500 = 4050 / 1e6 = 0.00405
 const row1 = [...db1.rows.values()][0];
 assert.equal(row1.status, 'settled');
 assert.ok(Math.abs(row1.cost - 0.00405) < 1e-12);

 // Second call skips cooled-down key #1 directly!
 await relay1.handle(
  {body: {contents: []}, headers: {}},
  makeReply(),
  {task_id: 't2', space_id: 'private', task: {executor: 'opencode'}},
  '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
 );
 assert.equal(calls.length, 3);
 assert.equal(calls[2].headers['x-goog-api-key'], 'secret-key-2');

 // 4) Concurrency semaphore & persistent concurrency outage fail-fast
 const sem = createSemaphore(() => 1);
 await sem.acquire();
 let secondAcquired = false;
 const p2 = sem.acquire().then(() => { secondAcquired = true; });
 await new Promise(r => setTimeout(r, 15));
 assert.equal(secondAcquired, false);
 assert.equal(sem.stats().queued, 1);
 sem.release();
 await p2;
 assert.equal(secondAcquired, true);
 sem.release();

 let concAttempts = 0;
 const concRelay = createUniversalRelay({
  id: 'pi',
  db: makeStubDb(),
  getConfig: () => ({endpoint: 'https://api.openai.com/v1', apiKey: 'sk-c'}),
  monthKey: () => '2026-12',
  now: () => '2026-12-29T00:00:00Z',
  clearHarnessDown: () => {},
  keyRefused: () => {},
  concurrencyTries: 2,
  sleepImpl: async () => {},
  fetchImpl: async () => {
   concAttempts++;
   return new Response('{"error":"concurrency_limit_exceeded"}', {status: 429, headers: {'content-type': 'application/json'}});
  },
 });
 const cRes1 = await concRelay.handle({body: {}, headers: {}}, makeReply(), {task_id: 'tc1', space_id: 'private', task: {executor: 'pi'}}, '/chat/completions');
 assert.equal(cRes1.statusCode, 429);
 assert.equal(cRes1.headers['retry-after'], '600');
 assert.equal(concAttempts, 2);
 // Immediate fail-fast for the same task without hitting fetch again.
 const cRes2 = await concRelay.handle({body: {}, headers: {}}, makeReply(), {task_id: 'tc1', space_id: 'private', task: {executor: 'pi'}}, '/chat/completions');
 assert.equal(cRes2.statusCode, 429);
 assert.equal(cRes2.headers['retry-after'], '600');
 assert.equal(concAttempts, 2);

 // 5) Atomic BEGIN IMMEDIATE budget reservation rejects over-budget requests with 402
 const budgetDb = makeStubDb();
 const budgetRelay = createUniversalRelay({
  id: 'acp',
  db: budgetDb,
  getConfig: () => ({endpoint: 'https://api.openai.com/v1', apiKey: 'sk-b', inputPrice: 1, outputPrice: 1, currency: 'CNY'}),
  monthKey: () => '2026-12',
  now: () => '2026-12-29T00:00:00Z',
  clearHarnessDown: () => {},
  keyRefused: () => {},
  getBudgets: () => ({monthly: 1.0, estimate: 0.6}),
  fetchImpl: async () => new Response(JSON.stringify({usage: {prompt_tokens: 10, completion_tokens: 10}}), {status: 200, headers: {'content-type': 'application/json'}}),
 });
 // Seed existing 0.5 CNY spend
 budgetDb.rows.set('seed', {id: 'seed', task_id: 't0', space_id: 'private', provider: 'acp', month: '2026-12', reserved: 0, cost: 0.5, status: 'settled', created: '', currency: 'CNY'});
 const bRes = await budgetRelay.handle({body: {}, headers: {}}, makeReply(), {task_id: 'tb1', space_id: 'private', task: {executor: 'acp'}}, '/chat/completions');
 assert.equal(bRes.statusCode, 402);
 assert.equal(budgetDb.rows.size, 1); // rolled back!
});

test('pi/harness.ts returns piMode instead of clobbering task mode', async () => {
 const {default: piHarness} = await import('../harnesses/pi/harness.ts');
 const inp = piHarness.input({}, 'private');
 assert.equal('mode' in inp, false, 'pi/harness.ts input() must not return mode');
 assert.ok(inp.piMode === 'rpc' || inp.piMode === 'json');
});

test('model-relay aborts upstream and settles reserved=0 on premature client disconnect', async () => {
 const {EventEmitter} = await import('node:events');
 const rows = new Map();
 const stubDb = {
  prepare(sql) {
   return {
    get() { return {total: 0}; },
    run(...args) {
     if (sql.startsWith('INSERT INTO usage')) {
      const [id, task_id, space_id, provider, month, reserved, status] = args;
      rows.set(id, {id, task_id, space_id, provider, month, reserved, status});
     } else if (sql.includes("status='outcome_unknown'")) {
      const r = rows.get(args[0]);
      if (r) Object.assign(r, {reserved: 0, status: 'outcome_unknown'});
     } else if (sql.includes("status='settled'")) {
      const r = rows.get(args[4]);
      if (r) Object.assign(r, {reserved: 0, status: 'settled'});
     }
    },
   };
  },
 };

 let aborted = false;
 const relay = createModelRelay({
  id: 'pi',
  db: stubDb,
  getConfig: () => ({endpoint: 'https://api.openai.com/v1', apiKey: 'sk-disc', inputPrice: 1, outputPrice: 1, currency: 'USD'}),
  monthKey: () => '2026-12',
  now: () => '2026-12-29T00:00:00Z',
  clearHarnessDown: () => {},
  keyRefused: () => {},
  maxConcurrency: 1,
  getBudgets: () => ({monthly: 100, estimate: 2.5}),
  fetchImpl: async (_url, init) => {
   init.signal.addEventListener('abort', () => { aborted = true; });
   return new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
   });
  },
 });

 const raw = new EventEmitter();
 raw.writableEnded = false;
 raw.destroyed = false;
 const reply = {
  raw,
  code() { return this; },
  header() { return this; },
  send(b) { return b; },
 };

 const p = relay.handle({body: {}, headers: {}}, reply, {task_id: 'td1', space_id: 'private', task: {executor: 'pi'}}, '/chat/completions');
 await new Promise(r => setTimeout(r, 15));
 assert.equal(relay.stats().active, 1);
 const inserted = [...rows.values()][0];
 assert.equal(inserted.reserved, 2.5);

 // Simulate premature client disconnect.
 raw.destroyed = true;
 raw.emit('close');
 await p;

 assert.equal(aborted, true);
 assert.equal(relay.stats().active, 0);
 assert.equal(inserted.reserved, 0);
 assert.equal(inserted.status, 'outcome_unknown');
});
