// Offline dashboard integration. No model connection or server socket is opened.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-execution-api-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'master.key');
process.env.HERALD_PROFILE = '{}';
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {profile} = await import('../core/profile.mjs');
const {db, getSetting, credential} = await import('../core/store.ts');
const {harnesses, setLimited} = await import('../core/harness.ts');
const {executionRoutes} = await import('../core/api/execution.ts');
harnesses.set('mock', {id: 'mock', label: 'Mock', executionProfiles: ['openai', 'anthropic']});

const app = Fastify();
const owner = {role: 'owner', isOwner: true, spaces: ['private', 'shared']};
let actor = owner;
app.addHook('onRequest', async req => { req.actor = actor; });
executionRoutes(app);
test.beforeEach(() => {
 actor = owner;
 delete profile.execution;
 db.exec("DELETE FROM credentials WHERE kind GLOB 'execution:*'; DELETE FROM settings WHERE key IN ('executionConfig','executionDisabled','harnesses')");
});
test.after(async () => {
 await app.close();
 db.close();
 rmSync(root, {recursive: true, force: true});
});

const provider = {id: 'one', endpoint: 'https://example.invalid/v1', protocol: 'openai'};
const row = {id: 'a', provider: 'one', harness: 'mock', model: 'chat', spaces: ['private'], roles: ['work'], inputPrice: 0.5};
const config = {providers: [provider], profiles: [row]};
const keys = {id: 'one', apiKey: 'sentinel-primary', fallbackKeys: ['sentinel-backup']};
async function call(method = 'GET', payload, code = 200) {
 const response = await app.inject({method, url: '/api/execution', payload});
 assert.doesNotMatch(response.body, /sentinel/);
 assert.equal(response.statusCode, code, response.body);
 return response.json();
}

test('all execution endpoints require an owner with complete space permissions', async () => {
 for (actor of [null, {...owner, role: 'admin'}, {...owner, isOwner: false}, {...owner, spaces: ['private']}]) {
  for (const method of ['GET', 'PUT', 'PATCH']) await call(method, undefined, actor ? 403 : 401);
 }
 actor = owner;
});

test('profiles, scoped validation, sealed provider keys and optimistic concurrency', async () => {
 const {revision} = await call();
 for (const patch of [{roles: ['unknown']}, {spaces: ['none']}, {harness: 'absent'}, {provider: 'other'},
  {inputPrice: -3}, {outputPrice: '1'}, {cachePrice: null}, {cacheTtlMs: -1}, {currency: 'xx'}, {apiKey: keys.apiKey}]) {
  await call('PUT', {revision, config: {...config, profiles: [{...row, ...patch}]}, credentials: [keys]}, 400);
 }
 await call('PUT', {revision, config: {...config, providers: [{...provider, endpoint: provider.endpoint + '?secret=sentinel'}]}}, 400);
 assert.equal(credential('private', 'execution:one'), null);
 const current = await call('PUT', {revision, config, credentials: [keys]});
 assert.equal(current.status.a.ready, true);
 assert.deepEqual(current.saved, ['one']);
 assert.equal(credential('private', 'execution:one').fallbackKeys.length, 1);
 assert.doesNotMatch(JSON.stringify(getSetting('executionConfig')), /sentinel/);
 assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM events').all()), /sentinel/);
 await call('PUT', {revision, config}, 409);
 for (const change of [{endpoint: 'https://second.invalid'}, {protocol: 'anthropic'}]) {
  await call('PUT', {revision: current.revision, config: {...config, providers: [{...provider, ...change}]}}, 400);
 }
 setLimited('profile:a', new Date(Date.now() + 60000).toISOString());
 const rotated = await call('PUT', {revision: current.revision, credentials: [{id: 'one', apiKey: 'sentinel-new'}]});
 assert.notEqual(current.revision, rotated.revision);
 assert.equal(rotated.status.a.ready, true);
 assert.equal(credential('private', 'execution:one').fallbackKeys, undefined);
});

test('running tasks pin their configuration and keys, unrelated additions remain possible', async () => {
 const {revision} = await call('PUT', {revision: (await call()).revision, config, credentials: [keys]});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,created,updated,execution_profile,execution_provider)
  VALUES ('run','private','t','p','running','work','','','a','one')`).run();
 await call('PUT', {revision, credentials: [keys]}, 409);
 await call('PUT', {revision, config: {...config, profiles: [{...row, model: 'other'}]}}, 409);
 await call('PUT', {revision, config: {profiles: [], providers: []}}, 409);
 await call('PATCH', {revision, kind: 'profiles', id: 'a', enabled: false}, 409);
 await call('PATCH', {revision, kind: 'providers', id: 'one', enabled: false}, 409);
 await call('PUT', {revision, config: {...config, profiles: [row, {...row, id: 'b'}]}});
 db.exec("UPDATE tasks SET status='complete' WHERE id='run'");
});

test('deployment policy takes precedence, permits independent pause and credential rotation without endpoint carryover', async () => {
 await call('PUT', {revision: (await call()).revision, config, credentials: [keys]});
 profile.execution = {...config, providers: [{...provider, endpoint: 'https://new.invalid/v1'}]};
 const initial = await call();
 assert.equal(initial.readOnly, true);
 assert.deepEqual(initial.saved, []);
 await call('PUT', {revision: initial.revision, config}, 409);
 const keyed = await call('PUT', {revision: initial.revision, credentials: [keys]});
 assert.equal(keyed.status.a.ready, true);
 const paused = await call('PATCH', {revision: keyed.revision, kind: 'providers', id: 'one', enabled: false});
 assert.equal(paused.status.a.ready, false);
 assert.deepEqual(getSetting('executionDisabled').providers, ['one']);
 assert.deepEqual(getSetting('executionConfig'), config);
 const resumed = await call('PATCH', {revision: paused.revision, kind: 'providers', id: 'one', enabled: true});
 assert.equal(resumed.status.a.ready, true);
 delete profile.execution;
 const restored = await call();
 assert.deepEqual(restored.saved, []);
 await call('PUT', {revision: restored.revision, config: {providers: [], profiles: []}});
 assert.equal(credential('private', 'execution:one'), null);
});
