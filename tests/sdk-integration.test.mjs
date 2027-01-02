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

const dir = fs.mkdtempSync(join(tmpdir(), 'herald-sdk-'));
process.env.HERALD_DATA = join(dir, 'data');
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Agent'}, owner: {name: 'Owner'}, extensions: []});
fs.writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

// Keep the complete scheduler, session filesystem and broker. Replace just the container process
// and root-only chown in this isolated test process, including when run on a machine with Docker.
const original = {execFile: childProcess.execFile, spawn: childProcess.spawn, chownSync: fs.chownSync};
const commands = [];
childProcess.execFile = (bin, args, ...rest) => {
 assert.equal(bin, 'docker');
 commands.push(args[0]);
 rest.at(-1)(null, '', '');
};
childProcess.spawn = (bin, args) => {
 assert.equal(bin, 'docker');
 assert.equal(args[0], 'wait');
 return Object.assign(new EventEmitter(), {stdout: new EventEmitter()});
};
fs.chownSync = () => {};
syncBuiltinESMExports();

const {db, root, setSetting, now} = await import('../core/store.ts');
const {extensions} = await import('../core/extension-loader.ts');
const {harnesses, registerTaskRole, setDenyRoles, pickHarness, addRoute, harnessDashboard, mainHarness, takeover} = await import('../core/harness.ts');
const {taskCreate, running} = await import('../core/tasks/lifecycle.ts');
const {INPUT_FILE} = await import('../core/tasks/runs.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {must} = await import('../core/access/index.ts');
const {harnessRoutes} = await import('../core/api/harnesses.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
after(() => {
 Object.assign(childProcess, {execFile: original.execFile, spawn: original.spawn});
 fs.chownSync = original.chownSync;
 syncBuiltinESMExports();
 running.clear();
 db.close();
 fs.rmSync(dir, {recursive: true, force: true});
});

test('dispatch resolves plugin role once, launches its eligible harness and publishes the broker result', async t => {
 const broker = fastify();
 lifecycleRoutes(broker);
 t.after(() => broker.close());
 const events = [], selections = [];
 let launched = Promise.withResolvers();
 let classifications = 0;
 registerTaskRole('triage', {label: 'Triage', defaultEffort: 'low'});
 for (const id of ['first', 'second', 'excluded', 'offline']) {
  harnesses.set(id, {
   id, label: id, dir: resolve('harnesses'),
   ready: () => ({ok: id !== 'offline'}),
   launch: {where: 'container', runner: 'run.mjs'},
   hasSession: () => false, model: (_space, role) => id + '-' + role,
  });
 }
 setDenyRoles('excluded', ['triage']);
 const ext = {
  name: 'task-routing', dir, manifest: {name: 'task-routing', version: '1.0.0'},
  mcpServers: () => [{name:'example', command:'node'}],
  routeTask() { classifications++; return {role: 'triage'}; },
  selectHarness(_task, role, candidates) {
   selections.push({role, candidates});
   return 'second';
  },
  onEvent(ev) {
   events.push(ev);
   if (ev.type === 'task.running' || ev.type === 'task.blocked') launched.resolve(ev.type);
  },
 };
 extensions.push(ext);
 t.after(() => extensions.splice(extensions.indexOf(ext), 1));
 t.after(() => { harnesses.clear(); setSetting('harnesses', {}); });
 const session = 'fixture';
 setSetting('sessionRuns', {[session]: {at: now(), model: 'old-model', role: 'work', harness: 'second'}});
 fs.writeFileSync(join(root, 'control', 'worker-ready'), '');
 const id = await taskCreate('private', 'Run triage', 'Read status', 'work', {platform: 'dashboard', test: true}, true, session);
 assert.equal(await launched.promise, 'task.running');
 assert.deepEqual(commands, ['run']);
 assert.equal(classifications, 1);
 assert.deepEqual(selections, [{role: 'triage', candidates: ['first', 'second']}]);
 const input = JSON.parse(fs.readFileSync(join(root, 'spaces', 'private', 'sessions', session, INPUT_FILE), 'utf8'));
 assert.equal(input.executor, 'second');
 assert.deepEqual(input.mcpServers, [], 'a harness without declared MCP support gets no external servers');
 assert.equal(input.model, 'second-triage');
 assert.equal(input.effort, 'low');
 assert.equal(input.role, 'triage');
 const response = await broker.inject({
  method: 'POST', url: '/result', headers: {authorization: 'Bearer ' + input.token}, payload: {text: 'Done'},
 });
 assert.equal(response.statusCode, 200);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status, 'complete');
 assert.deepEqual(events.map(e => e.type), ['task.queued', 'task.running', 'task.completed']);
 assert.ok(events.every(e => e.ts && e.taskId === id && e.spaceId === 'private' && e.data.id === id));
 // Owner pins and standing routes win. Plugin edits to the candidate array cannot add denied harnesses.
 assert.equal(pickHarness({origin: '{"executor":"first"}'}, 'triage').id, 'first');
 addRoute({name: 'manual', use: 'first', words: ['manual']});
 assert.equal(pickHarness({origin: '{}', title: 'manual'}, 'triage').id, 'first');
 assert.equal(selections.length, 1);
 // A failure must reuse the role of the failed run and exclude the failed harness.
 running.delete(id);
 launched = Promise.withResolvers();
 harnesses.get('second').limitReset = () => new Date(Date.now() + 60000).toISOString();
 const retry = await taskCreate('private', 'Retry triage', 'Read status', 'work', {platform: 'dashboard', test: true}, true, 'retry');
 assert.equal(await launched.promise, 'task.running');
 const retryInput = JSON.parse(fs.readFileSync(join(root, 'spaces', 'private', 'sessions', 'retry', INPUT_FILE), 'utf8'));
 const failure = await broker.inject({
  method: 'POST', url: '/failure', headers: {authorization: 'Bearer ' + retryInput.token}, payload: {error: 'rate limit'},
 });
 assert.equal(failure.statusCode, 200);
 assert.deepEqual(events.filter(e => e.taskId === retry).map(e => e.type), ['task.queued', 'task.running', 'task.queued']);
 assert.deepEqual(selections.at(-1), {role: 'triage', candidates: ['first']});
 const pending = db.prepare('SELECT status,origin FROM tasks WHERE id=?').get(retry);
 assert.equal(pending.status, 'queued');
 assert.equal(JSON.parse(pending.origin).executor, 'first');
 db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(retry);
 await new Promise(resolve => setImmediate(resolve));
 running.delete(retry);
 ext.selectHarness = (_task, _role, candidates) => { candidates.push('excluded'); return 'excluded'; };
 assert.equal(pickHarness({origin: '{}'}, 'triage').id, 'first');
});

test('dashboard probes each harness once and preserves main and fallback decisions', t => {
 const ids = ['a', 'b', 'c', 'd'];
 let probes = 0;
 for (const id of ids) {
  harnesses.set(id, {
   id, label: id, models: {perRole: true}, launch: {where: 'container'},
   ready() { probes++; return {ok: id !== 'd'}; },
  });
 }
 t.after(() => { harnesses.clear(); setSetting('harnesses', {}); });
 // Count executed reads, including statements prepared on earlier requests.
 const reads = t.mock.method(Object.getPrototypeOf(db.prepare('SELECT 1')), 'get');
 for (const [down, limited] of [['', ''], ['a', ''], ['b', 'ac'], ['c', 'a'], ['abc', '']]) {
  setSetting('harnesses', {
   down: Object.fromEntries([...down].map(id => [id, {cred: ''}])),
   limited: Object.fromEntries([...limited].map(id => [id, new Date(Date.now() + 60000).toISOString()])),
  });
  probes = 0;
  reads.mock.resetCalls();
  const dashboard = harnessDashboard();
  assert.equal(probes, ids.length);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), ['harnesses', 'harnessModels']);
  assert.equal(dashboard.provider, mainHarness());
  assert.equal(dashboard.fallback, takeover(dashboard.provider));
  assert.deepEqual(dashboard.harnesses.filter(h => h.main).map(h => h.id), [dashboard.provider]);
 }
});

test('plugin vetoes take precedence on real dashboard routes and broker capability checks', async t => {
 const app = fastify();
 t.after(() => app.close());
 const actor = {userId: 'owner', role: 'owner', isOwner: true, spaces: ['private']};
 app.addHook('onRequest', async req => { req.actor = actor; });
 harnessRoutes(app);
 tasksRoutes(app);
 const allow = {name: 'allow', authorize: () => true};
 const veto = {
  name: 'veto',
  authorize: (who, action, resource) => {
   if (who.userId !== 'owner') return null;
   if (action === 'tool.write' && resource.taskId === 'write-test') return false;
   if (action === 'space.write' && resource.spaceId === 'private') return false;
   if (action === 'role.check' && resource.roles.includes('owner')) return false;
   return null;
  },
 };
 extensions.push(allow, veto);
 t.after(() => { extensions.length = 0; });
 assert.equal((await app.inject({url: '/api/harnesses'})).statusCode, 403);
 const refused = await app.inject({
  method: 'POST', url: '/api/tasks', payload: {spaceId: 'private', title: 'Denied', prompt: 'Test'},
 });
 assert.equal(refused.statusCode, 403);
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE title='Denied'").get().n, 0);
 const task = {id: 'write-test', space_id: 'private', origin: '{"platform":"dashboard"}', mode: 'work', approved: now()};
 assert.throws(() => must(task, 'tool.write'), {statusCode: 403});
 extensions.pop();
 assert.doesNotThrow(() => must(task, 'tool.write'));
 assert.throws(() => must({...task, approved: null}, 'tool.write'), {statusCode: 403});
 actor.role = 'member';
 assert.equal((await app.inject({url: '/api/harnesses'})).statusCode, 403);
});

test('extension operation arguments preserve tool, task and account scope across equivalent writes and upgrades', async t => {
 const {hash} = await import('../core/store.ts');
 const {tools} = await import('../core/extension-loader.ts');
 const {toolsRoutes} = await import('../core/broker/routes/tools.ts');
 const broker = fastify();
 toolsRoutes(broker);
 const primary = 'sample_upload', other = 'second_upload';
 const received = [];
 const tool = {
  mutating: () => true,
  operationArgs: ({account, resource}) => ({account, resource, tool: 'ignored'}),
  run: async (w, args) => {
   received.push(args);
   return {ticket: received.length};
  },
 };
 for (const name of [primary, other]) tools.set(name, {tool, ext: {name: 'sample'}});
 t.after(async () => { tools.delete(primary); tools.delete(other); await broker.close(); });
 const client = id => {
  const token = randomBytes(24).toString('hex');
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved)
   VALUES(?,'private','write','sample','running','work','{"platform":"dashboard"}',?,?,?)`).run(id,now(),now(),now());
  db.prepare("INSERT INTO worker_tokens VALUES(?,?,'private',?)").run(hash(token),id,Date.now()+60000);
  return async payload => broker.inject({method:'POST',url:'/tool',headers:{authorization:'Bearer '+token},payload});
 };
 const call = client('normalize-one');
 const args = {account:'a',resource:'x',timeout:30};
 assert.equal((await call({...args,tool:primary})).json().ticket,1);
 assert.deepEqual(received[0],args);
 assert.equal((await call({tool:primary,...args,timeout:80})).json().ticket,1);
 assert.equal((await call({...args,account:'b',tool:primary})).json().ticket,2);
 assert.equal((await call({...args,resource:'y',tool:primary})).json().ticket,3);
 assert.equal((await call({...args,tool:other})).json().ticket,4);
 assert.equal((await client('normalize-two')({...args,tool:primary})).json().ticket,5);
 const legacy = {tool:primary,account:'legacy',resource:'x',timeout:45};
 db.prepare("INSERT INTO operations VALUES(?,?,?,'done',?,?)")
  .run(hash('normalize-one:'+JSON.stringify(legacy)),'normalize-one',primary,JSON.stringify({ticket:6}),now());
 assert.equal((await call({account:'legacy',resource:'x',timeout:45,tool:primary})).json().ticket,6);
 assert.equal(received.length,5);
 const prior = {account:'pending',resource:'x',timeout:30,tool:primary};
 db.prepare("INSERT INTO operations VALUES(?,?,?,'unknown',NULL,?)")
  .run(hash('normalize-one:'+JSON.stringify(prior)),'normalize-one',primary,now());
 assert.equal((await call({tool:primary,...prior})).statusCode,409);
 // This raw body matches the old normalized shape, but the effective account changed.
 tool.operationArgs = () => ({account:'new',resource:'x'});
 assert.equal((await call({tool:primary,account:'a',resource:'x'})).json().ticket,6);
 assert.equal(received.length,6);
 db.prepare("UPDATE tasks SET approved=NULL WHERE id='normalize-one'").run();
 assert.equal((await call({...args,tool:primary})).statusCode,403);
});
