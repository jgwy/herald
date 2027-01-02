import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import cookie from '@fastify/cookie';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-sdk-backend-'));
const dir = join(root, 'team-feed');
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 mode: 'team', agent: {name: 'Helper'}, orgName: 'Studio', tagline: 'News', extensions: [],
});
process.env.HERALD_EXTENSIONS = dir;
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
mkdirSync(dir);
writeFileSync(join(dir, 'extension.json'), JSON.stringify({name: 'team-feed', version: '1.0.0', description: 'Team feed', herald: '>=0.2'}));
writeFileSync(join(dir, 'index.ts'), `
 import {defineExtension, db, ORG, TAGLINE, resolvedAgentName, personalOnboarded, isKnownRole, listeners} from '@herald/sdk';
 export default defineExtension({
  migrations: [{version: 1, up(conn) { conn.exec('CREATE TABLE feed(kind TEXT, task TEXT, status TEXT)'); }}],
  runtimeFacts: () => ({org: ORG, tagline: TAGLINE, agent: resolvedAgentName(), setup: personalOnboarded(), work: isKnownRole('work')}),
  start({signal}) {
   const listener = kind => db.prepare('INSERT INTO feed(kind) VALUES(?)').run(kind);
   listeners.add(listener);
   signal.addEventListener('abort', () => listeners.delete(listener), {once: true});
  },
  stop() {},
  onTaskEvent(ev) {
   db.prepare('INSERT INTO feed VALUES(?,?,?)').run(ev.type, ev.taskId, ev.data.status);
  },
 });
`);
const {db, now, event, publishTaskState, listeners} = await import('../core/store.ts');
const {loadExtensions, extensions, startExtension, stopExtension, startExtensions, checkNames, swapExtension, needsRestart, emitCoreEvent, runPluginMigrations} = await import('../core/extensions.ts');
const {listServices, getService, requireService, defineService} = await import('../core/sdk/services.ts');
const {mountAuthProviders} = await import('../core/extension-auth.ts');
const {authenticated, startSession} = await import('../core/api/auth.ts');
const {publicAuthProviders, getActor} = await import('../core/sdk/auth.ts');
after(() => {
 db.close();
 rmSync(root, {recursive: true, force: true});
});

test('an external SDK extension receives kernel task summaries and can unsubscribe from the live feed', async t => {
 const [plugin] = await loadExtensions();
 assert.equal(plugin?.name, 'team-feed');
 assert.deepEqual(plugin.runtimeFacts(), {org: 'Studio', tagline: 'News', agent: 'Helper', setup: false, work: true});
 const before = listeners.size;
 await startExtension(plugin);
 t.after(() => swapExtension(plugin.name, null));
 assert.equal(listeners.size, before + 1);
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('t','private','T','','queued','work',?,?,?)")
  .run(JSON.stringify({test: true}), now(), now());
 event('task', 'Queued', 'private', 't');
 // Legacy listeners can mutate their own copy only. A custom event cannot impersonate a kernel notification.
 const observed = [];
 extensions.unshift({name: 'legacy', onEvent(ev) { ev.data.status = 'changed'; }});
 extensions.push({name: 'observer', onEvent(ev) { observed.push(ev); }});
 try {
  emitCoreEvent({type: 'task.completed', data: {status: 'custom'}});
  db.prepare("UPDATE tasks SET status='complete' WHERE id='t'").run();
  publishTaskState('t');
  assert.equal(observed.at(-1).data.status, 'complete');
  assert.ok(observed.at(-1).ts);
 } finally {
  extensions.shift();
  extensions.pop();
 }
 assert.deepEqual(db.prepare('SELECT kind, task, status FROM feed ORDER BY rowid').all().map(r => Object.values(r)), [
  ['task', null, null], ['task.queued', 't', 'queued'], ['task.completed', 't', 'complete'],
 ]);
 await stopExtension(plugin);
 assert.equal(listeners.size, before);
});

test('managed schedules never overlap, survive rollback and stop on unload', async t => {
 t.mock.timers.enable({apis: ['setInterval']});
 const trace = [];
 const gate = Promise.withResolvers();
 const name = 'ticker';
 const plugin = version => ({
  name, dir, manifest: {name, version, description: 'Ticker'},
  start(ctx) { this.context = ctx; trace.push('start ' + ctx.manifest.version); },
  stop() { assert.ok(this.context.signal.aborted); trace.push('stop ' + version); },
  schedules: [{id: 'count', intervalMs: 1000, run: async ctx => {
   trace.push('tick ' + ctx.manifest.version);
   await gate.promise;
  }}],
 });
 const first = plugin('1.0.0');
 assert.equal(await swapExtension(name, first), '');
 const signal = first.context.signal;
 assert.equal(first.context.dir, dir);
 t.mock.timers.tick(3000);
 gate.resolve();
 await Promise.resolve();
 assert.deepEqual(trace, ['start 1.0.0', 'tick 1.0.0']);
 const broken = plugin('2.0.0');
 broken.start = ctx => { broken.context = ctx; throw new Error('fixture'); };
 await assert.rejects(swapExtension(name, broken), /fixture/);
 assert.ok(signal.aborted && broken.context.signal.aborted && !first.context.signal.aborted);
 t.mock.timers.tick(1000);
 await swapExtension(name, plugin('3.0.0'));
 t.mock.timers.tick(1000);
 await swapExtension(name, null);
 t.mock.timers.tick(5000);
 assert.deepEqual(trace.slice(2), ['stop 1.0.0', 'stop 2.0.0', 'start 1.0.0', 'tick 1.0.0', 'stop 1.0.0', 'start 3.0.0', 'tick 3.0.0', 'stop 3.0.0']);
 assert.throws(() => checkNames({name, schedules: [{id: 'bad', hour: 24, run() {}}]}), /hour/);
});

test('only ready extensions serve requests, and a failed start cannot skip the next plugin', async t => {
 const app = fastify();
 t.after(() => app.close());
 const gate = Promise.withResolvers();
 const make = (name, start) => ({
  name, dir, manifest: {name, version: '1.0.0'}, start,
  services: {info: defineService('1.0.0', {name})},
  authProviders: [{id: name, label: name, enabled: () => true, startUrl: '/api/auth/' + name + '/start',
   routes(scope) { scope.get('/start', async () => ({name})); }}],
 });
 const bad = make('incomplete', async () => { await gate.promise; throw new Error('fixture'); });
 const good = make('ready', async () => {});
 extensions.push(bad, good);
 t.after(async () => { await stopExtension(good); extensions.length = 0; });
 mountAuthProviders(app);
 await app.ready();
 const login = async name => (await app.inject('/api/auth/' + name + '/start')).statusCode;
 assert.equal(await login('incomplete'), 404);
 const pending = startExtensions();
 assert.deepEqual(listServices(), []);
 assert.deepEqual(publicAuthProviders(), []);
 assert.equal(getService('incomplete', 'info', '*'), undefined);
 assert.equal(await login('incomplete'), 404);
 gate.resolve();
 await pending;
 assert.deepEqual(extensions.map(e => e.name), ['ready']);
 assert.equal(await login('incomplete'), 404);
 assert.equal(await login('ready'), 200);
 assert.deepEqual(publicAuthProviders().map(p => p.id), ['ready']);
 assert.deepEqual(listServices().map(s => s.provider), ['ready']);
 assert.equal(requireService('ready', 'info', '*').name, 'ready');
 await stopExtension(good);
 assert.equal(await login('ready'), 404);
 assert.throws(() => requireService('ready', 'info', '*'), {statusCode: 503});
});

test('migrations refuse async callbacks before execution and roll back returned thenables', async () => {
 const migrate = up => runPluginMigrations({name: 'sync-only', migrations: [{version: 1, up}]});
 let called = false;
 assert.throws(() => migrate(async () => { called = true; }), /同步/);
 assert.equal(called, false);
 assert.throws(() => migrate(conn => {
  conn.exec('CREATE TABLE never_committed (id TEXT)');
  return Promise.reject(new Error('fixture'));
 }), /同步/);
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='never_committed'").get(), undefined);
 assert.equal(migrate(() => {}), 1);
});

test('provider callbacks bind only as owner and sign in only active users in that provider and tenant', async t => {
 const app = fastify();
 await app.register(cookie);
 t.after(() => app.close());
 const accounts = {};
 for (const [id, role] of [['owner', 'owner'], ['admin', 'admin'], ['alice', 'member']]) {
  db.prepare('INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)').run(id,id,role,now(),now());
  startSession({setCookie(name, token) { accounts[id] = {[name]: token}; }}, id);
 }
 let enabled = true;
 const provider = id => ({
  id, label: id, enabled: () => enabled, startUrl: '/api/auth/' + id + '/start',
  async routes(scope, ctx) {
   await Promise.resolve();
   const bind = async req => { ctx.bindIdentity(req, {subject: 'A', tenant: req.query.tenant || 'north'}, req.query.user); return {}; };
   scope.get('/bind', bind);
   scope.post('/bind', bind);
   scope.post('/remove', async req => { ctx.unbindIdentity(req, {subject: 'A', tenant: 'north'}); return {}; });
   scope.get('/start', async (req, reply) => { ctx.startIdentitySession(reply, {subject: 'A', tenant: req.query.tenant}); return {}; });
   scope.get('/missing', async (_req, reply) => { ctx.startSession(reply); return {}; });
  },
 });
 const broken = {...provider('broken'), async routes(scope) {
  scope.get('/start', async () => ({}));
  await Promise.resolve();
  throw new Error('fixture');
 }};
 const login = {name: 'sign-in', authProviders: [provider('first'), provider('second'), broken]};
 extensions.push(login);
 t.after(() => extensions.splice(extensions.indexOf(login), 1));
 assert.ok(needsRestart(login, false));
 assert.throws(() => checkNames({name: 'other', authProviders: [provider('first')]}), /first/);
 mountAuthProviders(app);
 app.get('/me', async req => authenticated(req) && getActor(req));
 await app.ready();
 const call = (path, method = 'GET', actor) => app.inject({url: '/api/auth/' + path, method, cookies: accounts[actor]});
 assert.deepEqual(publicAuthProviders().map(p => p.id), ['first', 'second']);
 assert.equal((await call('broken/start')).statusCode, 503);
 assert.equal((await call('first/missing')).statusCode, 403);
 const bind = (actor, user = 'alice') => call('first/bind?user=' + user, 'POST', actor);
 assert.equal((await call('first/bind?user=alice', 'GET', 'owner')).statusCode, 405);
 assert.equal((await bind()).statusCode, 401);
 assert.equal((await bind('admin')).statusCode, 403);
 assert.equal((await bind('owner')).statusCode, 200);
 assert.equal((await bind('owner', 'owner')).statusCode, 409);
 assert.equal((await call('second/start?tenant=north')).statusCode, 403);
 assert.equal((await call('first/start?tenant=south')).statusCode, 403);
 const signIn = () => call('first/start?tenant=north');
 const response = await signIn();
 assert.equal(response.statusCode, 200);
 const session = async cookies => (await app.inject({url: '/me', cookies})).json();
 const cookieOf = r => Object.fromEntries(r.cookies.map(c => [c.name,c.value]));
 const first = cookieOf(response);
 assert.equal((await session(first)).userId, 'alice');
 assert.equal((await session(first)).role, 'member');
 assert.equal((await call('first/bind?user=alice&tenant=south', 'POST', 'owner')).statusCode, 200);
 const otherTenant = cookieOf(await call('first/start?tenant=south'));
 assert.equal((await call('second/bind?user=alice', 'POST', 'owner')).statusCode, 200);
 const otherProvider = cookieOf(await call('second/start?tenant=north'));
 db.prepare("UPDATE users SET status='disabled' WHERE id='alice'").run();
 assert.equal((await signIn()).statusCode, 403);
 db.prepare("UPDATE users SET status='active' WHERE id='alice'").run();
 assert.equal((await call('first/remove', 'POST', 'owner')).statusCode, 200);
 assert.equal((await signIn()).statusCode, 403);
 assert.equal(await session(first), false);
 assert.equal((await session(otherTenant)).userId, 'alice');
 assert.equal((await session(otherProvider)).userId, 'alice');
 assert.equal((await session(accounts.alice)).userId, 'alice');
 assert.equal((await session(accounts.owner)).userId, 'owner');
 enabled = false;
 assert.equal((await signIn()).statusCode, 404);
});

test('CLI, background failure and restart recovery publish the resulting task states', async t => {
 const {requestRoutes, issueKey} = await import('../channels/cli/server.ts');
 const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
 const {quiescent, recoverRunningTasks} = await import('../core/tasks/lifecycle.ts');
 const {harnesses} = await import('../core/harness.ts');
 const {hash} = await import('../core/store.ts');
 const app = fastify();
 requestRoutes(app);
 lifecycleRoutes(app);
 t.after(() => app.close());
 const seen = [];
 extensions.push({name: 'changes', onTaskEvent: ev => { seen.push(ev); }});
 harnesses.set('pinned', {id: 'pinned', label: 'Pinned'});
 t.after(() => { extensions.pop(); harnesses.delete('pinned'); });
 const states = id => seen.filter(ev => ev.taskId === id).map(ev => ev.type);
 const headers = {authorization: 'Bearer ' + issueKey('owner', 'fixture')};
 await quiescent(async () => {
  const ask = await app.inject({method: 'POST', url: '/api/cli/ask', headers, payload: {prompt: 'Test', test: true, executor: 'pinned'}});
  assert.equal(ask.statusCode, 200);
  const {id} = ask.json();
  assert.equal(seen.at(-1).data.executor, 'pinned');
  const cancel = await app.inject({method: 'POST', url: '/api/cli/tasks/' + id + '/cancel', headers});
  assert.equal(cancel.statusCode, 200);
  assert.deepEqual(states(id).slice(-2), ['task.queued', 'task.cancelled']);
  await new Promise(resolve => setImmediate(resolve));
 });
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('team','Team','company',?)").run(now());
 const seed = (id, mode = 'work', origin = {}) =>
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'team','T','','running',?,?,?,?)")
   .run(id, mode, JSON.stringify({test: true, ...origin}), now(), now());
 for (const [id, mode] of [['overheard', 'qa'], ['digest', 'distill']]) {
  seed(id, mode, {implicit: mode === 'qa'});
  db.prepare("INSERT INTO worker_tokens VALUES(?,?,'team',?)").run(hash(id), id, Date.now() + 60000);
  const response = await app.inject({method: 'POST', url: '/failure', headers: {authorization: 'Bearer ' + id}, payload: {error: 'fixture'}});
  assert.equal(response.statusCode, 200);
  assert.deepEqual(states(id), ['task.cancelled']);
 }
 seed('resume');
 seed('uncertain');
 db.prepare("INSERT INTO operations(id,task_id,tool,status,created) VALUES('op','uncertain','x','pending',?)").run(now());
 await recoverRunningTasks();
 assert.deepEqual(states('resume'), ['task.queued']);
 assert.deepEqual(states('uncertain'), ['task.blocked']);
});

test('CLI account hooks apply the same name and access checks across SDK versions', async t => {
 const {readExtension, cliUserOpOf, cliUserFields, memberValueLabels, toolManifest} = await import('../core/extensions.ts');
 const fixture = async (name, fields) => {
  const folder = join(root, name);
  mkdirSync(folder);
  writeFileSync(join(folder, 'extension.json'), JSON.stringify({name, version: '1.0.0', description: 'Accounts', herald: '>=0.2'}));
  writeFileSync(join(folder, 'index.mjs'), 'export default ' + fields);
  return readExtension(folder);
 };
 const op = '{locale: {description: "Language", memberValue: true, run: () => "ok"}}';
 for (const [name, ops, fields] of [['accounts', 'cliUserOps', 'cliUserFields'], ['legacy-accounts', 'friendOps', 'friendFields']]) {
  const ext = await fixture(name, `{${ops}: ${op}, ${fields}: ["locale"]}`);
  checkNames(ext);
  extensions.push(ext);
  try {
   assert.equal(cliUserOpOf('locale').run(), 'ok');
   assert.equal(cliUserOpOf('constructor'), null);
   const {valueOnly} = await import('../core/access/policy.ts');
   const change = {action:'friend', op:'locale'};
   assert.equal(valueOnly(change), true);
   ext.cliUserOps.locale.memberValue = 'false';
   assert.equal(valueOnly(change), false);
   assert.deepEqual(memberValueLabels().cliUserOps, []);
   ext.cliUserOps.locale.memberValue = true;
   assert.deepEqual(cliUserFields(), ['locale']);
   assert.deepEqual(memberValueLabels().cliUserOps, ['locale']);
   const guest = toolManifest({space_id:'guest', origin:'{}'});
   assert.deepEqual(guest.cliUserOps, []);
   assert.equal(guest.friendOps, guest.cliUserOps);
   const owner = toolManifest({space_id:'private', origin:'{"isOwner":true}'});
   assert.equal(owner.cliUserOps[0].name, 'locale');
   assert.equal(owner.friendOps, owner.cliUserOps);
   assert.throws(() => checkNames({name:'duplicate', cliUserOps:ext.cliUserOps}), /locale/);
  } finally {
   extensions.splice(extensions.indexOf(ext), 1);
  }
  const invalid = await fixture(name+'-reserved', `{${ops}: {approve:{memberValue:true}}}`);
  assert.throws(() => checkNames(invalid), /approve/);
 }
 await assert.rejects(fixture('ambiguous-ops', `{friendOps:${op}, cliUserOps:${op}}`), /only one/);
 await assert.rejects(fixture('ambiguous-fields', '{friendFields:[], cliUserFields:[]}'), /only one/);
});
