import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-model-relay-unified-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Agent'},
 owner: {name: 'Owner'},
 timezone: {id: 'Asia/Shanghai', label: 'UTC+8'},
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, saveCredential, getSetting, setSetting} = await import('../core/store.ts');
const {createModelRelay, validateUpstreamBaseUrl, resolveUpstreamUrl} = await import('../core/protocols/model-relay.ts');
const {default: codexHarness} = await import('../harnesses/codex/harness.ts');

test.after(() => {
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

function makeStubDb() {
 const rows = new Map();
 let inTx = false;
 let snapshot = null;
 return {
  rows,
  get isTransaction() { return inTx; },
  exec(sql) {
   if (sql.startsWith('BEGIN')) { inTx = true; snapshot = new Map([...rows].map(([k, v]) => [k, {...v}])); }
   else if (sql === 'COMMIT') { inTx = false; snapshot = null; }
   else if (sql === 'ROLLBACK') {
    inTx = false;
    if (snapshot) { rows.clear(); for (const [k, v] of snapshot) rows.set(k, v); snapshot = null; }
   }
  },
  prepare(sql) {
   return {
    get(...args) {
     if (sql.includes('space_id=?')) {
      const [provider, month, space, currency] = args;
      let total = 0;
      for (const r of rows.values()) {
       if (r.provider === provider && r.month === month && r.space_id === space && r.currency === currency) total += r.cost + r.reserved;
      }
      return {total};
     }
     const [provider, month, currency] = args;
     let total = 0;
     for (const r of rows.values()) {
      if (r.provider === provider && r.month === month && r.currency === currency) total += r.cost + r.reserved;
     }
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
     } else if (sql.includes("status='outcome_unknown'")) {
      const r = rows.get(args[0]);
      if (r) Object.assign(r, {reserved: 0, status: 'outcome_unknown'});
     } else if (sql.includes("status='usage_unknown'")) {
      const r = rows.get(args[0]);
      if (r) Object.assign(r, {reserved: 0, status: 'usage_unknown'});
     }
    },
   };
  },
 };
}

function makeReply(raw = new EventEmitter()) {
 raw.writableEnded = false;
 raw.destroyed = false;
 const res = {statusCode: 200, headers: {}, body: null};
 return {
  raw,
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
}

test('validateUpstreamBaseUrl blocks private IPs, link-local, CGNAT, IPv6 ULA/mapped, and cloud metadata over HTTPS', () => {
 // Public HTTPS and loopback HTTP/HTTPS remain allowed.
 for (const ok of [
  'https://api.openai.com/v1',
  'https://172.32.0.1/v1',
  'https://8.8.8.8/v1',
  'http://127.0.0.1:8080/v1',
  'https://127.0.0.1:8443/v1',
  'http://localhost:3000',
  'http://[::1]:4000/v1',
 ]) {
  assert.doesNotThrow(() => validateUpstreamBaseUrl(ok), `expected ${ok} to be allowed`);
 }

 // Private, link-local, unspecified, CGNAT, ULA, IPv4-mapped IPv6, and cloud metadata must all be rejected.
 for (const blocked of [
  'https://10.0.0.1/v1',
  'https://10.255.255.254/v1',
  'https://172.16.0.1/v1',
  'https://172.31.255.254/v1',
  'https://192.168.1.1/v1',
  'https://169.254.169.254/latest/meta-data',
  'http://169.254.169.254/latest/meta-data',
  'https://169.254.170.2/v2/credentials',
  'https://100.64.0.1/v1',
  'https://0.0.0.0/v1',
  'https://127.0.0.2/v1',
  'https://224.0.0.1/v1',
  'https://[::]/v1',
  'https://[fe80::1]/v1',
  'https://[fc00::1]/v1',
  'https://[fd00:ec2::254]/latest/meta-data',
  'https://[::ffff:169.254.169.254]/v1',
  'https://[::ffff:10.0.0.1]/v1',
  'https://[::ffff:192.168.0.10]/v1',
  'https://metadata.google.internal/computeMetadata/v1/',
  'https://metadata.goog/computeMetadata/v1/',
 ]) {
  assert.throws(() => validateUpstreamBaseUrl(blocked), `expected ${blocked} to be blocked`);
  assert.throws(() => resolveUpstreamUrl(blocked, '/v1/responses'), `expected resolveUpstreamUrl(${blocked}) to throw`);
 }
});

test('ModelRelay hooks: beforeRequest, retryBodyOnError, createSseEventTransformer, computeCost, redaction, and failWhenAllKeysCooling', async () => {
 const stubDb = makeStubDb();
 const settings = new Map();
 const events = [];
 const observedErrors = [];
 const sentBodies = [];
 let nowVal = 1_700_000_000_000;

 const relay = createModelRelay({
  id: 'custom-harness',
  provider: 'custom-provider',
  label: 'Custom',
  defaultProtocol: 'messages',
  cooldownSettingKey: 'customCooldowns',
  failWhenAllKeysCooling: true,
  db: stubDb,
  getConfig: () => ({
   endpoint: 'https://api.example.invalid/v1',
   apiKey: 'secret-primary-alpha',
   fallbackKeys: ['secret-backup-beta'],
   model: 'allowed-model',
   inputPrice: 1,
   outputPrice: 2,
   currency: 'USD',
  }),
  monthKey: () => '2026-12',
  now: () => new Date(nowVal).toISOString(),
  nowMsImpl: () => nowVal,
  clearHarnessDown: () => {},
  keyRefused: () => {},
  event: (k, m) => events.push({k, m}),
  getSetting: (k, d) => (settings.has(k) ? settings.get(k) : d),
  setSetting: (k, v) => settings.set(k, v),
  beforeRequest({body, config}) {
   if (body.model !== config.model) return {status: 403, body: {error: 'Model not authorized'}};
   delete body.internal_flag;
  },
  retryBodyOnError({status, errorText, body}) {
   if (status === 400 && /unsupported_thinking/.test(errorText)) {
    const next = {...body};
    delete next.thinking;
    return next;
   }
   return null;
  },
  computeCost(_cfg, _proto, usage) {
   return {cost: 0.42, totalInput: usage.input_tokens || 0, output: usage.output_tokens || 0, cached: 0, written: 0};
  },
  createSseEventTransformer() {
   return (block) => block.includes('"ping"') ? `event: injected\ndata: {"ok":true}\n\n${block}` : block;
  },
  onUpstreamError(info) {
   observedErrors.push(info);
  },
  fetchImpl: async (_url, init) => {
   const parsed = JSON.parse(String(init.body));
   sentBodies.push({key: init.headers['x-api-key'], body: parsed});
   if (parsed.failAllKeys) {
    const k = init.headers['x-api-key'];
    return new Response(`denied for ${k} sk-leakedtoken12345`, {
     status: k === 'secret-primary-alpha' ? 402 : 401,
     headers: k === 'secret-primary-alpha' ? {'retry-after': '30'} : {},
    });
   }
   if (parsed.thinking) {
    return new Response('{"error":"unsupported_thinking"}', {status: 400});
   }
   const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50}}}\n\n',
    'event: ping\ndata: {"type":"ping"}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":25}}\n\n',
   ].join('');
   return new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from(sse, 'utf8')); c.close(); },
   }), {status: 200, headers: {'content-type': 'text/event-stream'}});
  },
 });

 const workerObj = {task_id: 't-hook', space_id: 'private', task: {executor: 'custom-harness'}};

 // 1) beforeRequest rejects unauthorized model without hitting upstream or inserting usage.
 const badModel = await relay.handle({body: {model: 'forbidden'}, headers: {}}, makeReply(), workerObj, '/v1/messages');
 assert.equal(badModel.statusCode, 403);
 assert.equal(sentBodies.length, 0);
 assert.equal(stubDb.rows.size, 0);

 // 2) retryBodyOnError heals HTTP 400 + createSseEventTransformer rewrites SSE + computeCost overrides settlement.
 const healed = await relay.handle(
  {body: {model: 'allowed-model', internal_flag: true, thinking: {type: 'enabled'}}, headers: {}},
  makeReply(),
  workerObj,
  '/v1/messages',
 );
 assert.equal(healed.statusCode, 200);
 assert.equal(sentBodies.length, 2);
 assert.equal('internal_flag' in sentBodies[0].body, false);
 assert.ok('thinking' in sentBodies[0].body);
 assert.equal('thinking' in sentBodies[1].body, false);
 assert.match(healed.body, /event: injected/);
 const settled = [...stubDb.rows.values()][0];
 assert.equal(settled.status, 'settled');
 assert.equal(settled.cost, 0.42);
 assert.equal(settled.input_tokens, 50);
 assert.equal(settled.output_tokens, 25);

 // 3) Exhausting both keys redacts secrets, persists Retry-After cooldown, and fails fast with 429 until cooldown expires.
 const failRes = await relay.handle({body: {model: 'allowed-model', failAllKeys: true}, headers: {}}, makeReply(), workerObj, '/v1/messages');
 assert.equal(failRes.statusCode, 401);
 assert.equal(failRes.body.includes('secret-backup-beta'), false);
 assert.equal(failRes.body.includes('sk-leakedtoken12345'), false);
 assert.equal(observedErrors.length, 1);
 assert.equal(observedErrors[0].safeErrorText.includes('secret-backup-beta'), false);
 assert.equal(observedErrors[0].errorText,observedErrors[0].safeErrorText);
 assert.equal(events.some(e => e.m.includes('secret-backup-beta') || e.m.includes('sk-leakedtoken12345')), false);
 assert.equal(relay.hasAvailableKey('private'), false);

 const fastFail = await relay.handle({body: {model: 'allowed-model'}, headers: {}}, makeReply(), workerObj, '/v1/messages');
 assert.equal(fastFail.statusCode, 429);
 assert.equal(fastFail.headers['retry-after'], '600');

 // Advance past key #1's 30s Retry-After window -> key #1 recovers.
 nowVal += 31_000;
 assert.equal(relay.hasAvailableKey('private'), true);
});

test('ModelRelay propagates client-disconnect abort mid-stream and settles outcome_unknown', async () => {
 const stubDb = makeStubDb();
 let aborted = false;
 let streamCancelled = false;

 const relay = createModelRelay({
  id: 'stream-abort-harness',
  db: stubDb,
  getConfig: () => ({endpoint: 'https://api.example.invalid/v1', apiKey: 'sk-stream'}),
  monthKey: () => '2026-12',
  now: () => '2026-12-29T00:00:00Z',
  clearHarnessDown: () => {},
  keyRefused: () => {},
  maxConcurrency: 1,
  fetchImpl: async (_url, init) => {
   init.signal.addEventListener('abort', () => { aborted = true; });
   const stream = new ReadableStream({
    start(controller) {
     controller.enqueue(Buffer.from('data: {"type":"response.output_text.delta","delta":"hel"}\n\n', 'utf8'));
    },
    cancel() { streamCancelled = true; },
   });
   return new Response(stream, {status: 200, headers: {'content-type': 'text/event-stream'}});
  },
 });

 const raw = new EventEmitter();
 raw.writableEnded = false;
 raw.destroyed = false;
 let sentStream = null;
 const reply = {
  raw,
  code() { return this; },
  header() { return this; },
  send(b) { sentStream = b; return b; },
 };

 await relay.handle(
  {body: {input: 'hi'}, headers: {}},
  reply,
  {task_id: 't-abort', space_id: 'private', task: {executor: 'stream-abort-harness'}},
  '/v1/responses',
 );
 assert.ok(sentStream, 'expected streaming Transform to be sent');
 assert.equal(relay.stats().active, 1);

 // Simulate client closing socket mid-stream.
 raw.destroyed = true;
 raw.emit('close');
 await new Promise(r => setTimeout(r, 20));

 assert.equal(aborted, true);
 assert.equal(streamCancelled || sentStream.destroyed, true);
 assert.equal(relay.stats().active, 0);
 const row = [...stubDb.rows.values()][0];
 assert.equal(row.status, 'outcome_unknown');
 assert.equal(row.reserved, 0);
});

test('Codex relay enforces SSRF blocking, rewrites Requests/SSE output_item.done, bills long-context tier, and rotates fallbackKeys', async (t) => {
 const app = fastify();
 const originalFetch = globalThis.fetch;
 t.after(async () => {
  globalThis.fetch = originalFetch;
  setSetting('relayKeyCooldowns:codex', {});
  await app.close();
 });

 codexHarness.brokerRoutes(app, {
  worker: () => ({space_id: 'private', task_id: 'codex-t1', task: {executor: 'codex', mode: 'work'}}),
 });
 await app.ready();

 // 1) SSRF private-IP endpoint is blocked before fetch is called.
 let fetchCalls = 0;
 globalThis.fetch = async () => { fetchCalls++; return new Response('{}', {status: 200}); };
 saveCredential('private', 'codex', {
  endpoint: 'https://169.254.169.254/v1',
  apiKey: 'sk-codex-ssrf',
  model: 'gpt-5-codex',
  inputPrice: 2,
  outputPrice: 10,
  cachePrice: 0.5,
  currency: 'USD',
 });
 const ssrfRes = await app.inject({method: 'POST', url: '/v1/responses', payload: {input: []}});
 assert.equal(ssrfRes.statusCode, 400);
 assert.equal(fetchCalls, 0);

 // 2) Key ring failover + request rewrite (low verbosity, live web_search) + SSE closeOpenItems + long-context pricing.
 const captured = [];
 const sseChunks = [
  'event: response.completed\n' +
  'data: ' + JSON.stringify({
   type: 'response.completed',
   response: {
    output: [{type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'Done'}]}],
    usage: {
     input_tokens: 300_000, // > 272,000 => input ×2, output ×1.5
     output_tokens: 10_000,
     input_tokens_details: {cached_tokens: 100_000, cache_write_tokens: 0},
    },
   },
  }) + '\n\n',
 ].join('');

 saveCredential('private', 'codex', {
  endpoint: 'https://codex-gateway.invalid/v1',
  apiKey: 'codex-key-primary',
  fallbackKeys: 'codex-key-backup',
  model: 'gpt-5-codex',
  inputPrice: 2,
  outputPrice: 10,
  cachePrice: 0.5,
  cacheWritePrice: 1,
  currency: 'USD',
 });

 globalThis.fetch = async (url, init) => {
  captured.push({url: String(url), auth: init.headers.authorization, body: JSON.parse(String(init.body))});
  if (init.headers.authorization === 'Bearer codex-key-primary') {
   return new Response('{"error":"insufficient quota"}', {status: 429, headers: {'content-type': 'application/json'}});
  }
  return new Response(new ReadableStream({
   start(c) { c.enqueue(Buffer.from(sseChunks, 'utf8')); c.close(); },
  }), {status: 200, headers: {'content-type': 'text/event-stream'}});
 };

 const okRes = await app.inject({
  method: 'POST',
  url: '/v1/responses',
  payload: {
   model: 'client-model',
   input: [{type: 'message', role: 'user', content: [{type: 'input_text', text: 'hello'}]}],
   tools: [{type: 'web_search_preview'}, {type: 'function', name: 'my_tool'}],
  },
 });
 assert.equal(okRes.statusCode, 200);
 assert.equal(captured.length, 2);
 assert.equal(captured[0].url, 'https://codex-gateway.invalid/v1/responses');
 assert.equal(captured[0].auth, 'Bearer codex-key-primary');
 assert.equal(captured[1].auth, 'Bearer codex-key-backup');
 assert.equal(captured[1].body.model, 'gpt-5-codex');
 assert.equal(captured[1].body.text.verbosity, 'low');
 assert.deepEqual(captured[1].body.tools, [{type: 'function', name: 'my_tool'}, {type: 'web_search'}]);

 // Stream injects response.output_item.done before response.completed.
 const doneIdx = okRes.body.indexOf('event: response.output_item.done');
 const completedIdx = okRes.body.indexOf('event: response.completed');
 assert.ok(doneIdx >= 0 && completedIdx > doneIdx, 'expected response.output_item.done before response.completed');

 // Verify long-context cost: fresh=200k * 2 * 2 = 800k, cached=100k * 0.5 * 2 = 100k, out=10k * 10 * 1.5 = 150k => 1,050,000 / 1e6 = 1.05 USD
 const usageRow = db.prepare("SELECT * FROM usage WHERE task_id='codex-t1' ORDER BY rowid DESC LIMIT 1").get();
 assert.equal(usageRow.status, 'settled');
 assert.equal(usageRow.input_tokens, 300_000);
 assert.equal(usageRow.output_tokens, 10_000);
 assert.equal(usageRow.cached_tokens, 100_000);
 assert.ok(Math.abs(usageRow.cost - 1.05) < 1e-12, `expected 1.05, got ${usageRow.cost}`);
 assert.equal(Object.keys(getSetting('relayKeyCooldowns:codex', {})).length, 1);
});

function offlineRelay(options={}){
 const db=makeStubDb(),events=[];
 const relay=createModelRelay({
  id:'test',db,maxConcurrency:1,
  getConfig:()=>({endpoint:'https://mock.invalid/v1',apiKey:'fixture',model:'sample'}),
  getBudgets:()=>({monthly:100,estimate:1}),
  monthKey:()=> '2030-01',now:()=>new Date().toISOString(),
  keyRefused:()=>{},clearHarnessDown:()=>{},...options,
 },e=>events.push(e));
 const post=(reply=makeReply(),recheck)=>relay.handle({body:{},headers:{}},reply,
  {task_id:'request',space_id:'team',task:{executor:'test'}},'/v1/responses',recheck);
 return {relay,events,rows:db.rows,post};
}

test('a disconnected or timed-out waiter releases its reservation without waiting for an active stream',async t=>{
 const gate=Promise.withResolvers();
 let hits=0;
 const {relay,rows,post}=offlineRelay({timeoutMs:100,fetchImpl:async()=>{
  hits++;
  await gate.promise;
  return Response.json({usage:{input_tokens:4}});
 }});
 t.mock.timers.enable({apis:['setTimeout']});
 const first=post();
 const disconnected=makeReply(),cancelled=post(disconnected);
 const expired=post();
 assert.equal(relay.stats().queued,2);
 disconnected.raw.destroyed=true;
 disconnected.raw.emit('close');
 assert.equal(relay.stats().queued,1);
 await cancelled;
 t.mock.timers.tick(101);
 assert.equal((await expired).statusCode,504);
 assert.equal(relay.stats().queued,0);
 assert.equal(hits,1);
 gate.resolve();
 assert.equal((await first).statusCode,504);
 assert.equal(relay.stats().active,0);
 assert.deepEqual([...rows.values()].map(r=>[r.status,r.reserved]),[
  ['outcome_unknown',0],['rejected',0],['rejected',0],
 ]);
});

test('rewrite rechecks authorization before retry and a lost retry is not billed as a rejection',async()=>{
 for(const revoke of [true,false]){
  let hits=0;
  const {relay,events,post}=offlineRelay({
   retryBodyOnError:()=>({adjusted:true}),
   fetchImpl:async()=>{
    if(++hits===1)return new Response('unsupported',{status:400});
    throw Error('lost connection');
   },
  });
  const result=await post(makeReply(),()=>{if(revoke)throw Error('revoked');});
  assert.equal(result.statusCode,revoke?403:502);
  assert.equal(hits,revoke?1:2);
  assert.deepEqual(events.map(e=>e.status),[revoke?'rejected':'outcome_unknown']);
  assert.equal(relay.stats().active,0);
 }
});

test('SSE blocks survive split CRLF separators and billing uses the original provider event',async()=>{
 const blocks=[];
 const {post,events}=offlineRelay({
  createSseEventTransformer:()=>block=>{blocks.push(block);return block.replace('"input_tokens":8','"input_tokens":0');},
  fetchImpl:async()=>new Response(new ReadableStream({
   start(c){
    for(const part of ['data: {"usage":{"input_tokens":8}}\r','\n\r','\ndata: [DONE]\r','\n\r','\n'])c.enqueue(Buffer.from(part));
    c.close();
   },
  }),{headers:{'content-type':'text/event-stream'}}),
 });
 const res=await post();
 assert.equal(blocks.length,2);
 assert.equal(res.body,'data: {"usage":{"input_tokens":0}}\n\ndata: [DONE]\n\n');
 assert.equal(events.length,1);
 assert.equal(events[0].inputTokens,8);
});

test('a broken pricing extension cannot strand a reservation or report a negative charge',async()=>{
 for(const computeCost of [()=>{throw Error('unavailable');},()=>({cost:-1,totalInput:1,output:1,cached:0,written:0})]){
  const {post,rows,events}=offlineRelay({computeCost,fetchImpl:async()=>Response.json({usage:{input_tokens:1}})});
  assert.equal((await post()).statusCode,200);
  assert.equal([...rows.values()][0].reserved,0);
  assert.deepEqual(events.map(e=>e.status),['usage_unknown']);
 }
});

test('queued calls skip a failed primary even with broken cooldown storage and observers',async()=>{
 const keys=[];
 const fail=()=>{throw Error('unavailable extension');};
 const {post,relay,rows,events}=offlineRelay({
  getConfig:()=>({endpoint:'https://mock.invalid',apiKey:'first',fallbackKeys:['second']}),
  event:fail,clearHarnessDown:fail,getSetting:()=>({}),setSetting:fail,
  fetchImpl:async(_,init)=>{
   keys.push(init.headers.authorization);
   return init.headers.authorization==='Bearer first'
    ?new Response('unauthorized',{status:401}):Response.json({usage:{input_tokens:1}});
  },
 });
 const responses=await Promise.all([post(),post()]);
 assert.deepEqual(responses.map(r=>r.statusCode),[200,200]);
 assert.deepEqual(keys,['Bearer first','Bearer second','Bearer second']);
 assert.deepEqual(events.map(e=>e.status),['settled','settled']);
 assert.deepEqual([...rows.values()].map(r=>r.reserved),[0,0]);
 assert.deepEqual(relay.stats(),{active:0,queued:0,limit:1});
});

test('all keys cooling while waiting rejects the queued reservation without a second upstream call',async()=>{
 let hits=0;
 const {post,relay,rows,events}=offlineRelay({
  failWhenAllKeysCooling:true,
  event:async()=>{throw Error('event sink down');},
  keyRefused:()=>{throw Error('observer down');},
  fetchImpl:async()=>{hits++;return new Response('unauthorized',{status:401});},
 });
 const responses=await Promise.all([post(),post()]);
 assert.deepEqual(responses.map(r=>r.statusCode),[401,429]);
 assert.equal(hits,1);
 assert.deepEqual(events.map(e=>e.status),['rejected','rejected']);
 assert.deepEqual([...rows.values()].map(r=>r.reserved),[0,0]);
 assert.deepEqual(relay.stats(),{active:0,queued:0,limit:1});
});

test('a blank key ring cannot acquire a slot or reserve the budget',async()=>{
 const {post,relay,rows}=offlineRelay({
  getConfig:()=>({endpoint:'https://mock.invalid',apiKey:'  ',fallbackKeys:[' ']}),
  fetchImpl:async()=>{throw Error('unreachable');},
 });
 assert.equal((await post()).statusCode,409);
 assert.equal(rows.size,0);
 assert.equal(relay.stats().active,0);
});
