import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const dir = mkdtempSync(join(tmpdir(), 'dashboard-state-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode: 'team', agent: {name: 'Demo'}, owner: {name: 'Owner'}});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, now} = await import('../core/store.ts');
const {authRoutes, authenticated, startSession} = await import('../core/api/auth.ts');
const {usersRoutes} = await import('../core/api/users.ts');
const {stateRoutes} = await import('../core/api/state.ts');
const {extensions} = await import('../core/extension-loader.ts');
const {failPlugin} = await import('../core/isolate.ts');
const app = Fastify();
await app.register(cookie);
app.addHook('onRequest', async req => { authenticated(req); });
db.exec("INSERT INTO admin VALUES(1,'demo','sso-only','',0,'[]')");
await authRoutes(app);
await usersRoutes(app);
stateRoutes(app);
app.get('/owner-session', async (_req, reply) => { startSession(reply); return {}; });
const cookieOf = response => response.headers['set-cookie'].split(';')[0];
const owner = cookieOf(await app.inject({url: '/owner-session'}));
const state = cookie => app.inject({url: '/api/state', headers: {cookie}});
test.after(async () => {
 await app.close();
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('team sign-in → dashboard → revocation filters aggregates and extension callbacks at source', async () => {
 const at = now();
 for (const id of ['alpha', 'beta']) {
  db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(id, id, at);
  db.prepare("INSERT INTO documents(id,space_id,title,body,source,version,updated) VALUES(?,?,?,'body','manual',1,?)").run(id, id, id, at);
 }
 const login = {username: 'reader', password: randomBytes(24).toString('hex')};
 const created = await app.inject({method: 'POST', url: '/api/users', headers: {cookie: owner},
  payload: {...login, spaces: [{spaceId: 'alpha', role: 'viewer'}]}});
 assert.equal(created.statusCode, 201);
 const userId = created.json().user.id;
 const session = await app.inject({method: 'POST', url: '/api/auth/login', payload: login});
 assert.equal(session.statusCode, 200);
 const member = cookieOf(session);
 for (const [id, space, origin] of [
  ['visible', 'alpha', {platform: 'web', webThread: 'one', userId}],
  ['hidden-peer', 'alpha', {platform: 'web', webThread: 'two', userId: 'peer'}],
  ['hidden-main', 'alpha', {platform: 'dashboard', webThread: 'main', isOwner: true}],
  ['hidden-space', 'beta', {platform: 'web', webThread: 'three', userId}],
 ]) {
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,'p','complete','work',?,?,?)")
   .run(id, space, id, JSON.stringify(origin), at, at);
  db.prepare("INSERT INTO events(space_id,task_id,kind,message,created) VALUES(?,?,'task',?,?)").run(space,id,id,at);
  db.prepare("INSERT INTO questions(id,task_id,body,created) VALUES(?,?,'hidden-question',?)").run(id,id,at);
 }
 let calls = 0;
 extensions.push({name: 'legacy', dir, state() { calls++; return {budget: 'hidden-budget'}; }},
  {name: 'scoped', dir, stateForActor(actor) { return {ids: actor.spaces}; }});
 const full = (await state(owner)).json();
 assert.ok(full.extensions, full.message);
 assert.equal(full.extensions.legacy.budget, 'hidden-budget');
 assert.equal(full.questions.length, 4);
 const view = await state(member);
 assert.equal(view.statusCode, 200);
 assert.doesNotMatch(view.body, /hidden-|beta/);
 assert.equal(calls, 1);
 const data = view.json();
 assert.deepEqual(data.extensions, {scoped: {ids: ['alpha']}});
 assert.deepEqual(data.actor.writableSpaces, []);
 assert.deepEqual(data.tasks.map(t => t.id), ['visible']);
 assert.deepEqual(data.events.map(e => e.task_id), ['visible']);
 assert.deepEqual(data.documents.map(d => d.id), ['alpha']);
 for (const field of ['runtime', 'harnesses', 'usageSummary', 'supervisor']) assert.equal(data[field], undefined);
 const revoke = await app.inject({method: 'PUT', url: '/api/users/'+userId+'/spaces', headers: {cookie: owner}, payload: {spaces: []}});
 assert.equal(revoke.statusCode, 200);
 const empty = (await state(member)).json();
 for (const field of ['spaces','tasks','documents','events','questions']) assert.deepEqual(empty[field], []);
 assert.equal((await app.inject({url: '/api/state'})).statusCode, 401);
});

test('sign-in offers only active provider metadata and hides failed or removed login pages', async () => {
 let active = true;
 const plugin = {name: 'login-demo', authProviders: [{id: 'demo', label: 'Demo', startUrl: '/api/auth/demo/start',
  enabled: () => active, internal: 'never-public'}]};
 extensions.push(plugin);
 const status = async () => (await app.inject({url: '/api/auth/status'})).json();
 const first = await status();
 assert.deepEqual(first.loginExtensions, ['login-demo']);
 assert.equal(first.providers[0].internal, undefined);
 active = false;
 assert.deepEqual((await status()).loginExtensions, []);
 assert.deepEqual((await status()).providers, []);
 active = true;
 failPlugin('auth-provider demo', 'fixture');
 assert.deepEqual((await status()).loginExtensions, []);
 extensions.pop();
 assert.deepEqual((await status()).providers, []);
});
