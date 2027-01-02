import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import Fastify from 'fastify';

// A plug-in whose routes clash or whose route function throws is marked failed (503) and the service keeps going.
test('a failing plug-in route stays in its own scope', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-iso-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db} = await import('../core/store.ts');
 t.after(() => db.close());
 const {mountIsolated, failedPlugins} = await import('../core/isolate.ts');
 const app = Fastify();
 app.get('/core', async () => ({ok: 'core'}));
 mountIsolated(app, 'extension good', s => s.get('/good', async () => ({ok: 'good'})));
 mountIsolated(app, 'extension clash', s => { s.get('/core', async () => ({ok: 'stolen'})); s.get('/clash-own', async () => ({ok: 1})); });
 mountIsolated(app, 'extension throws', s => { s.get('/throws', async () => ({ok: 1})); throw new Error('boom'); });
 await app.ready();
 t.after(() => app.close());
 const get = async url => { const r = await app.inject({url}); return [r.statusCode, r.json()]; };
 assert.deepEqual(await get('/core'), [200, {ok: 'core'}]);
 assert.deepEqual(await get('/good'), [200, {ok: 'good'}]);
 assert.equal((await get('/clash-own'))[0], 503);
 assert.equal((await get('/throws'))[0], 503);
 assert.deepEqual([...failedPlugins.keys()].sort(), ['extension clash', 'extension throws']);
});
