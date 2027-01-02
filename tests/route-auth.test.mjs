import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';

// The dashboard API needs a login whatever way the path is spelt (e.g. "/%61pi/state": a check on the raw URL misses it
// while the router decodes it). Boots the real service on a free port with an empty data dir.
test('no spelling of an /api/ path skips the login', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-auth-'));
 writeFileSync(join(dir, 'key'), randomBytes(32));
 writeFileSync(join(dir, 'profile.json'), JSON.stringify({agent: {name: 'Test'}, owner: {name: 'Owner'}, timezone: {id: 'UTC', label: 'UTC'}}));
 const env = {...process.env, HERALD_DATA: join(dir, 'data'), HERALD_KEY: join(dir, 'key'),
  HERALD_CONFIG: join(dir, 'profile.json'), HERALD_BROKER_HOST: '127.0.0.1', HERALD_PORT: '0'};
 const p = spawn(process.execPath, ['core/main.ts'], {env, stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
 t.after(() => { p.kill('SIGKILL'); rmSync(dir, {recursive: true, force: true}); });
 let out = '';
 p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
 let base;
 p.on('message', message => { base = message.dashboardURL; });
 let up = false;
 for (let i = 0; i < 60 && !up && p.exitCode === null; i++) { await new Promise(r => setTimeout(r, 250)); try { up = base && (await fetch(base + '/health')).status > 0; } catch {} }
 assert.ok(up, 'service did not start: ' + out.slice(-500));
 // First run: setting up the admin needs the one-time token from the data folder (not whoever comes first).
 const setup = body => fetch(base + '/api/auth/setup', {method: 'POST', headers: {'content-type': 'application/json', origin: base}, body: JSON.stringify(body)});
 assert.equal((await setup({username: 'x', password: 'a-long-enough-password'})).status, 403);
 assert.equal((await setup({username: 'x', password: 'a-long-enough-password', setupToken: 'guess'})).status, 403);
 const {readFileSync} = await import('node:fs');
 const token = readFileSync(join(dir, 'data', 'control', 'setup-token'), 'utf8').trim();
 assert.ok(token && !out.includes(token), 'setup token must stay out of service logs');
 assert.equal((await setup({username: 'x', password: 'a-long-enough-password', setupToken: token})).status, 200);
 for (const path of ['/api/state', '/%61pi/state', '/%2561pi/state', '/api/%73tate', '/API/state', '//api/state', '/api/./state', '/api/../api/state']) {
  const r = await fetch(base + path, {redirect: 'manual'});
  const type = r.headers.get('content-type') || '';
  // Refused, or (a path no API route matches) the dashboard's own page; never API data.
  assert.ok([401, 403, 404].includes(r.status) || (r.status === 200 && type.startsWith('text/html')), `${path} answered ${r.status} ${type} without a login`);
 }
});
