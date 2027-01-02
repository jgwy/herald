import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import Fastify from 'fastify';

test('only a ready extension can publish an instance avatar on the sign-in screen', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-avatar-'));
 process.env.HERALD_DATA = join(dir, 'data');
 process.env.HERALD_KEY = join(dir, 'key');
 process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}, extensions: []});
 writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
 const {db} = await import('../core/store.ts');
 const {extensions} = await import('../core/extension-loader.ts');
 const {authRoutes} = await import('../core/api/auth.ts');
 const {avatarRoutes} = await import('../core/api/avatar.ts');
 const app = Fastify();
 t.after(async () => {
  await app.close();
  extensions.length = 0;
  db.close();
  rmSync(dir, {recursive: true, force: true});
 });
 await authRoutes(app);
 avatarRoutes(app);
 const status = async () => (await app.inject('/api/auth/status')).json();
 const path = '/api/auth/avatar';
 const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
 extensions.push({name: 'starting', start() {}, publicAvatar: () => png});
 assert.equal((await status()).avatarUrl, '');
 assert.equal((await app.inject(path)).statusCode, 404);

 const provider = {name: 'brand', publicAvatar: async () => png};
 extensions.push(provider);
 const info = await status();
 assert.equal(info.authenticated, false);
 assert.equal(info.avatarUrl, path);
 assert.deepEqual(info.loginExtensions, []);
 const response = await app.inject(path);
 assert.equal(response.statusCode, 200);
 assert.equal(response.headers['content-type'], 'image/png');
 assert.deepEqual(response.rawPayload, png);
 assert.equal((await app.inject(path + '/file')).statusCode, 404);
 for (const invalid of [
  null, 'https://example.org/avatar.png', Buffer.from('<svg onload="alert(1)"/>'),
  Buffer.from('<html>not an avatar</html>'), png.subarray(0, 8),
  Buffer.concat([png.subarray(0, -12), Buffer.alloc(512 * 1024), png.subarray(-12)]),
 ]) {
  provider.publicAvatar = () => invalid;
  assert.equal((await app.inject(path)).statusCode, 404);
 }
 provider.publicAvatar = async () => { throw Error('provider detail'); };
 const unavailable = await app.inject(path);
 assert.equal(unavailable.statusCode, 404);
 assert.doesNotMatch(unavailable.body, /provider detail/);
});
