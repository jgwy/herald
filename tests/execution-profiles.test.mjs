import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {after, test} from 'node:test';
import fastify from 'fastify';

const dir = fs.mkdtempSync(join(tmpdir(), 'herald-execution-'));
process.env.HERALD_DATA = join(dir, 'data');
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Agent'}, owner: {name: 'Owner'}, harnesses: ['opencode', 'pi'], extensions: []});
process.env.HERALD_ACP_MODULE = resolve('core/protocols/acp.mjs');
fs.writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const original = {execFile: childProcess.execFile, spawn: childProcess.spawn, chownSync: fs.chownSync, fetch};
const broker = fastify();
const calls = [];
const secrets = /mock-secret-|mock\.invalid/;
const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
const headers = token => ({authorization: 'Bearer ' + token});
const request = (token, url, payload = {}) => broker.inject({method: 'POST', url, headers: headers(token), payload});

// Use real scheduler, runner scripts, worker authentication, Fastify relay and SQLite. Simulate
// Docker and the two command-line agents, keeping even the mock upstream entirely in-process.
childProcess.execFile = (bin, args, ...rest) => {
 assert.equal(bin, 'docker');
 assert.doesNotMatch(args.join(' '), secrets);
 rest.at(-1)(null, '', '');
};
childProcess.spawn = (bin, args, {env}) => {
 const child = Object.assign(new EventEmitter(), {stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter()});
 if (bin === 'docker') return child;
 const pi = bin === 'pi';
 assert.ok(pi || bin === 'opencode');
 const base = pi ? read(join(env.PI_CODING_AGENT_DIR, 'models.json')).providers['herald-relay'].baseUrl
  : read(env.OPENCODE_CONFIG).provider.herald.options.baseURL;
 assert.match(env.HOME, /profile-[a-f0-9]{64}\/home$/);
 assert.ok(!args.includes('--session') && !args.includes('--continue'));
 setImmediate(async () => {
  const url = new URL(base).pathname + (pi ? '/v1/messages' : '/chat/completions');
  const response = await request(env.HERALD_TOKEN, url, {model: 'worker-override', reasoning_effort: 'wrong'});
  assert.equal(response.statusCode, 200, response.body);
  const text = response.json().text;
  const event = pi ? {type: 'agent_end', messages: [{role: 'assistant', content: [{type: 'text', text}]}]}
   : {type: 'text', sessionID: 'fresh', part: {text}};
  child.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
  child.emit('close', 0);
 });
 return child;
};
fs.chownSync = () => {};
syncBuiltinESMExports();

const {db, root, setSetting, getSetting, saveCredential, listeners} = await import('../core/store.ts');
const {loadHarnesses, harnessOf, pickHarness, mountHarnessBrokerRoutes, executionProfileStatus, executionStillAllowed, setLimited, clearLimited, setDenyRoles} = await import('../core/harness.ts');
const {executionCredentialKind, parseExecutionConfig} = await import('../core/execution/profiles.ts');
const {taskCreate, running} = await import('../core/tasks/lifecycle.ts');
const {kick} = await import('../core/tasks/dispatch.ts');
const {INPUT_FILE} = await import('../core/tasks/runs.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {worker} = await import('../core/broker/context.ts');
const {extensions} = await import('../core/extensions.ts');
const custom = join(dir, 'example-model');
fs.mkdirSync(custom);
fs.writeFileSync(join(custom, 'harness.json'), JSON.stringify({name:'example-model', version:'1.0.0', herald:'>=0.2'}));
fs.writeFileSync(join(custom, 'harness.ts'), `
 import {defineHarness, executionRelay, db, monthKey, now, keyRefused, clearHarnessDown} from '@herald/sdk';
 export default defineHarness({
  id:'example-model', label:'Example', executionProfiles:['gemini'],
  ready:()=>({ok:false}), hasSession:()=>false, launch:{where:'container',runner:'run.mjs'},
  input:(_task,_space,protocol)=>({protocol}),
  brokerRoutes(app,ctx){
   executionRelay({id:'example-model',maxConcurrency:1,db,monthKey,now,keyRefused,clearHarnessDown,getConfig:()=>null})
    .register(app,'/sample',ctx);
  }
 });
`);
process.env.HERALD_HARNESSES=custom;
await loadHarnesses();
lifecycleRoutes(broker);
let hold;
let arrived;
globalThis.fetch = async (url, init) => {
 if (new URL(url).hostname === 'mock.invalid') {
  calls.push({url, headers: init.headers, body: JSON.parse(init.body)});
  if (JSON.parse(init.body).hold) await new Promise(resolve=>{hold=resolve;arrived.resolve();});
  if (JSON.parse(init.body).messages?.[0]?.content === 'invalid') return Response.json({error:'invalid request'}, {status:400});
  if (url.includes(':streamGenerateContent')) {
   const first = 'data: {"usageMetadata":{"promptTokenCount":120,"cachedContentTokenCount":80}}';
   const partial = 'data: {"usageMetadata":{"candidatesTokenCount":5,"thoughtsTokenCount":2}}';
   const end = 'data: {"usageMetadata":{"candidatesTokenCount":8}}';
   return new Response([first,partial,end,'data: [DONE]',''].join('\n\n'),{headers:{'Content-Type':'text/event-stream'}});
  }
  if (url.includes(':generateContent')) {
   if (JSON.parse(init.body).offline) throw Error('fixture offline');
   return Response.json({text:'response-fixture'});
  }
  if (url.includes('/first/')) return Response.json({error: init.headers.authorization}, {status: 401});
  return Response.json({text: 'Done', usage: {input_tokens: 100, output_tokens: 20, cached_tokens: 10}});
 }
 const res = await broker.inject({method: init.method, url: new URL(url).pathname, headers: init.headers, payload: init.body});
 return new Response(res.body, {status: res.statusCode});
};
mountHarnessBrokerRoutes(broker, {worker});
await broker.ready();
fs.writeFileSync(join(root, 'control', 'worker-ready'), '');
after(async () => {
 await broker.close();
 running.clear();
 Object.assign(childProcess, {execFile: original.execFile, spawn: original.spawn});
 fs.chownSync = original.chownSync;
 globalThis.fetch = original.fetch;
 syncBuiltinESMExports();
 db.close();
 fs.rmSync(dir, {recursive: true, force: true});
});

const providers = ['first', 'second', 'other'].map(id => ({
 id, endpoint: 'https://mock.invalid/' + id, protocol: id === 'other' ? 'anthropic' : 'openai',
}));
const profiles = providers.map(({id}) => ({
 id: 'lane-' + id, harness: id === 'other' ? 'pi' : 'opencode', provider: id,
 roles: [id === 'other' ? 'light' : 'work'], spaces: ['private'], model: 'model-' + id,
 effort: id === 'other' ? 'low' : 'high', inputPrice: 2, outputPrice: 4, cachePrice: 1, currency: 'EUR',
}));
const config = {providers, profiles};
test.beforeEach(() => {
 calls.length = 0;
 setSetting('executionConfig', config);
 setSetting('executionDisabled', {});
 setSetting('harnesses', {});
 for (const p of providers) saveCredential('private', executionCredentialKind(p.id), {...p, apiKey: 'mock-secret-' + p.id});
});
const task = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const waitForStart = () => new Promise((resolve, reject) => {
 const listener = (kind, _space, id) => {
  if (!['running', 'blocked'].includes(kind)) return;
  listeners.delete(listener);
  if (kind === 'blocked') reject(new Error(task(id).error));
  else resolve(id);
 };
 listeners.add(listener);
});
const start = async (session, extra = {}) => {
 const launched = waitForStart();
 const id = await taskCreate('private', 'Test', 'Read status', 'work', {platform: 'dashboard', test: true, ...extra}, true, session);
 assert.equal(await launched, id);
 return id;
};
const home = session => join(root, 'spaces', 'private', 'sessions', session);
async function runAgent(session, id) {
 const folder = home(session);
 process.env.HERALD_INPUT = join(folder, INPUT_FILE);
 const input = read(process.env.HERALD_INPUT);
 assert.doesNotMatch(JSON.stringify(input), secrets);
 const {runMain} = await import('../harnesses/' + input.executor + '/run.mjs');
 await runMain({worker: resolve('.'), session: folder, tmp: dir, workspace: dir});
 assert.equal(task(id).status, 'complete', task(id).error);
 assert.equal(task(id).result, 'Done');
 assert.equal(harnessOf(input.executor).hasSession(folder, session, input.sessionScope), true);
 assert.equal(harnessOf(input.executor).hasSession(folder, session), false);
 running.delete(id);
 return input;
}

test('strict catalog, scoped eligibility, native fallback only outside a matching policy', () => {
 assert.throws(() => parseExecutionConfig({...config, providers: providers.concat(providers[0])}));
 assert.throws(() => parseExecutionConfig({...config, profiles: [{...profiles[0], apiKey: 'inline'}]}));
 assert.throws(() => parseExecutionConfig({providers: [{...providers[0], endpoint: 'https://mock.invalid?key=inline'}]}));
 assert.throws(() => parseExecutionConfig({providers: [], profiles}));
 setSetting('executionConfig', {});
 saveCredential('private', 'opencode', {apiKey: 'mock-secret-native', endpoint: 'https://mock.invalid/native', model: 'native'});
 assert.deepEqual(pickHarness({origin: '{}', space_id: 'private'}, 'work'), {id: 'opencode'});
 setSetting('executionConfig', config);
 const t = {origin: '{}', space_id: 'private'};
 const chosen = pickHarness(t, 'work');
 assert.equal(pickHarness(t, 'light').profile.id, 'lane-other');
 assert.deepEqual(pickHarness({...t, space_id: 'guest'}, 'work'), {id: 'opencode'});
 setDenyRoles('opencode', ['work']);
 assert.ok(pickHarness(t, 'work').problem);
 setDenyRoles('opencode', []);
 setSetting('executionDisabled', {profiles: ['lane-first'], providers: ['second']});
 assert.ok(pickHarness(t, 'work').problem);
 assert.equal(executionStillAllowed(chosen, 'private', 'work'), false);
 setSetting('executionDisabled', {});
 const reset = new Date(Date.now() + 60_000).toISOString();
 setLimited('profile:lane-first', reset);
 assert.equal(pickHarness(t, 'work').profile.id, 'lane-second');
 setLimited('profile:lane-second', new Date(Date.now() + 120_000).toISOString());
 assert.equal(pickHarness(t, 'work').retryAt, reset);
 clearLimited('profile:lane-first');
 clearLimited('profile:lane-second');
 assert.equal(executionStillAllowed(chosen, 'private', 'work'), true);
});

test('providers require bound credentials and SDK consumers cannot change dispatch state',async()=>{
 const {executionProfiles,executionProviders}=await import('../core/sdk.ts');
 executionProfiles()[0].roles.length=0;
 executionProviders()[0].endpoint='https://new.invalid';
 const t={origin:'{}',space_id:'private'};
 assert.equal(pickHarness(t,'work').profile.id,'lane-first');
 for(const data of [{},{endpoint:providers[0].endpoint},{protocol:'openai'}]){
  saveCredential('private',executionCredentialKind('first'),{...data,apiKey:'mock-secret-unbound'});
  assert.equal(pickHarness(t,'work').profile.id,'lane-second');
 }
});

test('a bad request stays local to one task and does not cool down the provider',async t=>{
 const events=[];
 const log=t.mock.method(console,'error',()=>{});
 extensions.push({name:'broken',onExecutionUsage(){throw Error('fixture');}}, {onExecutionUsage:e=>events.push(e)});
 t.after(()=>extensions.splice(-2));
 const session='bad-request';
 const id=await start(session);
 const {token}=read(join(home(session),INPUT_FILE));
 const rejected=await request(token,'/v1/opencode/chat/completions',{messages:[{role:'user',content:'invalid'}]});
 assert.equal(rejected.statusCode,400);
 assert.deepEqual(events.map(event=>event.status),['rejected']);
 assert.equal(events[0].taskId,id);
 assert.equal(events[0].profileId,'lane-first');
 assert.ok(log.mock.calls.some(c=>c.arguments.includes('execution.usage')));
 assert.equal((await request(token,'/failure',{error:'invalid request'})).statusCode,200);
 assert.equal(task(id).status,'blocked');
 assert.equal(executionProfileStatus(profiles[0]).ready,true);
 assert.equal(calls.length,1);
 running.delete(id);
});

test('OpenCode retries on a sibling profile, with isolated credentials, sessions, rates and worker tokens', async () => {
 const session = 'shared';
 const id = await start(session);
 const first = read(join(home(session), INPUT_FILE));
 assert.equal(first.model, 'model-first');
 assert.doesNotMatch(JSON.stringify(first), secrets);
 const oldDir = join(home(session), 'opencode', first.sessionScope);
 fs.mkdirSync(oldDir, {recursive: true});
 fs.writeFileSync(join(oldDir, 'session.json'), '{"sessionId":"old"}');
 assert.equal((await request(first.token, '/v1/opencode/models/foo:generateContent')).statusCode, 403);
 assert.equal((await request(first.token, '/v1/pi/messages')).statusCode, 403);
 const rejected = await request(first.token, '/v1/opencode/chat/completions', {model: 'override'});
 assert.equal(rejected.statusCode, 401);
 assert.doesNotMatch(rejected.body, secrets);
 assert.ok(executionProfileStatus(profiles[0]).downSince);
 assert.equal(executionProfileStatus(profiles[1]).ready, true);
 assert.equal((await request(first.token, '/failure', {error: 'upstream failed'})).statusCode, 200);
 assert.equal(task(id).status, 'queued');
 const launched = waitForStart();
 running.delete(id);
 kick();
 await launched;
 assert.equal(task(id).execution_profile, 'lane-second');
 // The replacement retires the first credential entirely.
 assert.equal((await request(first.token, '/v1/opencode/chat/completions')).statusCode, 401);
 assert.equal(db.prepare('SELECT count(*) n FROM worker_tokens WHERE task_id=?').get(id).n,1);
 const second = await runAgent(session, id);
 assert.notEqual(first.sessionScope, second.sessionScope);
 assert.equal(second.model, 'model-second');
 assert.equal(second.effort, 'high');
 assert.equal(getSetting('sessionRuns')[session].profileId, 'lane-second');
 assert.equal(calls.length, 2);
 for (const [i, lane] of ['first', 'second'].entries()) {
  assert.equal(calls[i].headers.authorization, 'Bearer mock-secret-' + lane);
  assert.equal(calls[i].body.model, 'model-' + lane);
  assert.equal(calls[i].body.reasoning_effort, 'high');
 }
 const rows = db.prepare('SELECT provider,status,currency,cost FROM usage WHERE task_id=? ORDER BY rowid').all(id);
 assert.deepEqual(rows.map(row => row.provider), ['profile:lane-first', 'profile:lane-second']);
 assert.deepEqual(rows.map(row => row.status), ['rejected', 'settled']);
 assert.equal(rows[1].currency, 'EUR');
 assert.equal(rows[1].cost, 270 / 1e6);
 assert.doesNotMatch(JSON.stringify(db.prepare('SELECT message FROM events').all()), secrets);
 saveCredential('private', executionCredentialKind('first'), {...providers[0], apiKey: 'mock-secret-rotated'});
 assert.equal(executionProfileStatus(profiles[0]).ready, true);
});
test('Pi sends a background turn to its allowed Messages endpoint and rejects a live configuration change', async () => {
 const id = await start('background', {background: true});
 assert.equal(task(id).execution_provider, 'other');
 const token = read(join(home('background'), INPUT_FILE)).token;
 setSetting('executionConfig', {...config, profiles: profiles.map(p => ({...p, model: 'replacement'}))});
 assert.equal((await request(token, '/v1/pi/messages')).statusCode, 403);
 setSetting('executionConfig', config);
 const input = await runAgent('background', id);
 assert.equal(input.provider, 'anthropic');
 assert.equal(input.role, 'light');
 const last = calls.at(-1);
 assert.equal(last.headers['x-api-key'], 'mock-secret-other');
 assert.equal(last.body.model, 'model-other');
 assert.equal(last.body.output_config.effort, 'low');
});

test('profile selectors can only choose an eligible sibling, not a new role, harness or resumed session',()=>{
 const job={space_id:'private',mode:'work',origin:'{}',approved:true};
 let selected;
 const picker={
  selectExecutionProfile(task, ctx) {
   selected=ctx;
   task.space_id='elsewhere';
   return 'lane-other';
  }
 };
 extensions.push(picker);
 try {
  assert.equal(pickHarness(job,'work').profile.id,'lane-first');
  assert.equal(job.space_id,'private');
  assert.equal(selected.team.spaceId,'private');
  assert.equal(selected.role,'work');
  assert.equal(selected.harness,'opencode');
  assert.deepEqual(selected.candidates.map(c=>c.id),['lane-first','lane-second']);
  assert.ok(Object.isFrozen(selected.candidates) && Object.isFrozen(selected.candidates[0]));
  assert.doesNotMatch(JSON.stringify(selected),secrets);
  picker.selectExecutionProfile=()=> 'lane-second';
  assert.equal(pickHarness(job,'work').profile.id,'lane-second');
  const retry={...job,origin:JSON.stringify({executor:'opencode',executorAuto:true,executorProfileAuto:'lane-first'})};
  assert.equal(pickHarness(retry,'work').profile.id,'lane-first');
  assert.equal(pickHarness({...retry,execution_tried:'["lane-second"]'},'work').profile.id,'lane-first');
  setSetting('executionDisabled',{profiles:['lane-second']});
  assert.equal(pickHarness(job,'work').profile.id,'lane-first');
  assert.equal(pickHarness(job,'light').profile.id,'lane-other');
 } finally { extensions.pop(); }
});

test('external harness → constrained Gemini route → streamed usage, missing usage and transport failure',async()=>{
 const provider={id:'third',endpoint:'https://mock.invalid/v1beta',protocol:'gemini'};
 const lane={...profiles[0],harness:'example-model',provider:'third',id:'custom-one',model:'fixture-a'};
 const second={...lane,id:'custom-two',model:'fixture-b'};
 const config={providers:[provider],profiles:[lane,second]};
 for(const model of ['../path','models/path','x?key=value','x:generateContent']) {
  assert.throws(()=>parseExecutionConfig({...config,profiles:[{...lane,model}]}));
 }
 setSetting('executionConfig',config);
 saveCredential('private',executionCredentialKind('third'),{...provider,apiKey:'mock-secret-third'});
 const seen=[];
 extensions.push({selectExecutionProfile:(_task,c)=>c.candidates[1].id,onExecutionUsage:e=>seen.push(e)});
 let id;
 try{
  id=await start('custom');
  const input=read(join(home('custom'),INPUT_FILE));
  assert.equal(task(id).execution_profile,second.id);
  assert.equal(task(id).execution_role,'work');
  assert.equal(input.model,'fixture-b');
  assert.equal(input.protocol,'gemini');
  assert.doesNotMatch(JSON.stringify(input),secrets);
  const post=(path,body)=>request(input.token,'/sample/'+path,body);
  for(const path of ['chat/completions','v1/messages','models/x:countTokens','models/x:generateContent?key=untrusted']){
   assert.equal((await post(path)).statusCode,403);
  }
  assert.equal(calls.length,0);
  const res=await post('v1beta/models/other:streamGenerateContent?alt=sse',{model:'override',contents:[{text:'private-text'}]});
  assert.equal(res.statusCode,200,res.body);
  assert.equal(calls[0].url,'https://mock.invalid/v1beta/models/fixture-b:streamGenerateContent?alt=sse');
  assert.equal(calls[0].headers['x-goog-api-key'],'mock-secret-third');
  assert.equal(calls[0].body.model,undefined);
  assert.equal(calls[0].body.reasoning_effort,undefined);
  const path='models/other:generateContent';
  assert.equal((await post(path)).statusCode,200);
  assert.equal((await post(path,{offline:true})).statusCode,502);
  const rows=db.prepare('SELECT * FROM usage WHERE task_id=? ORDER BY rowid').all(id);
  assert.deepEqual(seen.map(e=>e.id),rows.map(r=>r.id));
  assert.deepEqual(seen.map(e=>e.status),['settled','usage_unknown','outcome_unknown']);
  assert.match(seen[0].sessionTag,/^[a-f0-9]{32}$/);
  assert.ok(seen.every(e=>e.sessionTag===seen[0].sessionTag));
  assert.equal(seen[0].harness,'example-model');
  assert.equal(seen[0].protocol,'gemini');
  assert.equal(seen[0].profileId,'custom-two');
  assert.equal(seen[0].providerId,'third');
  assert.equal(seen[0].inputTokens,120);
  assert.equal(seen[0].outputTokens,10);
  assert.equal(seen[0].cacheReadTokens,80);
  assert.equal(seen[0].cacheWriteTokens,0);
  assert.equal(seen[0].cost,rows[0].cost);
  assert.equal(seen[0].cost,200/1e6);
  assert.equal('inputTokens' in seen[1],false);
  assert.ok(seen.every(e=>Object.isFrozen(e)));
  assert.doesNotMatch(JSON.stringify(seen),/mock-secret|mock\.invalid|private-text|response-fixture|override/);
  assert.ok(!JSON.stringify(seen).includes(input.token));
  // Both policy edits and worker revocation while waiting must prevent a second fetch.
  for(const update of ['disable','revoke']){
   arrived=Promise.withResolvers();
   const sent=calls.length;
   const inflight=Promise.resolve(post(path,{hold:true}));
   await Promise.race([arrived.promise,inflight.then(r=>assert.fail('unexpected early response '+r.statusCode))]);
   const queued=Promise.resolve(post(path,{}));
   for(let i=0;i<20 && db.prepare("SELECT count(*) n FROM usage WHERE task_id=? AND status='reserved'").get(id).n<2;i++) await new Promise(resolve=>setImmediate(resolve));
   assert.equal(calls.length,sent+1);
   assert.equal(db.prepare("SELECT count(*) n FROM usage WHERE task_id=? AND status='reserved'").get(id).n,2);
   if(update==='disable')setSetting('executionDisabled',{profiles:[second.id]});
   else db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(id);
   hold();
   assert.equal((await inflight).statusCode,200);
   assert.equal((await queued).statusCode,403);
   assert.equal(calls.length,sent+1);
   assert.equal(seen.at(-1).status,'rejected');
   assert.equal(db.prepare("SELECT count(*) n FROM usage WHERE task_id=? AND status='reserved'").get(id).n,0);
   setSetting('executionDisabled',{});
  }
 } finally {
  extensions.pop();
  if(id)running.delete(id);
 }
});

test('a slow takeover cannot alternate indefinitely between expired cooldowns', () => {
 const t = {space_id: 'private', execution_profile: 'lane-second', execution_role: 'work',
  origin: JSON.stringify({executorAuto: true, executor: 'opencode'}), execution_tried: '["lane-first"]'};
 setLimited('profile:lane-second', new Date(Date.now() + 60_000).toISOString());
 try {
  assert.ok(pickHarness(t, 'work').retryAt);
  assert.equal(pickHarness({...t, execution_tried: null}, 'work').profile.id, 'lane-first');
 } finally { clearLimited('profile:lane-second'); }
});

test('the native pool waits for the first eligible cooldown and rechecks policy before launch', t => {
 setSetting('executionConfig',{});
 const order=['opencode','pi','example-model'];
 setSetting('harnesses',{order});
 for(const name of order) t.mock.method(harnessOf(name),'ready',()=>({ok:true}));
 const task={space_id:'private',mode:'work',origin:'{}'};
 const pick=pickHarness(task,'work');
 assert.equal(pick.id,'opencode');
 setDenyRoles('opencode',['work']);
 assert.equal(executionStillAllowed(pick,'private','work',{}),false);
 assert.equal(executionStillAllowed(pick,'private','work',{executor:'opencode'}),true);
 assert.equal(executionStillAllowed(pick,'private','work',{executor:'opencode',executorAuto:true}),false);
 const until=new Date(Date.now()+60000).toISOString();
 setLimited('opencode',new Date(Date.now()+30000).toISOString());
 setLimited('pi',until);
 setLimited('example-model',new Date(Date.now()+90000).toISOString());
 assert.equal(executionStillAllowed(pick,'private','work',{executor:'opencode'}),false);
 assert.deepEqual(pickHarness(task,'work'),{id:'pi',retryAt:until});
});
