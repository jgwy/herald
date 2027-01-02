import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {registerHooks} from 'node:module';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'sdk-wide-primitives-'));
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}, extensions: []});
process.env.SUPER_SECRET_HOST_ENV = 'host-only-secret-value-123456';
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

// Stub Vite virtual module and extensionless relative imports under web/ so web/extensions.ts runs under node:test.
registerHooks({
 resolve(specifier, context, nextResolve) {
  if (specifier === 'virtual:herald-plugins') {
   return {url: 'virtual:herald-plugins', shortCircuit: true};
  }
  if (context.parentURL?.includes('/web/') && specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
   return nextResolve(specifier + '.ts', context);
  }
  return nextResolve(specifier, context);
 },
 load(url, context, nextLoad) {
  if (url === 'virtual:herald-plugins') {
   return {
    format: 'module',
    source: 'export const extensions = []; export const harnesses = []; export const channels = [];',
    shortCircuit: true,
   };
  }
  return nextLoad(url, context);
 },
});

const sdk = await import('../core/sdk.ts');
const {applyExtensionNavFilters} = await import('../web/extensions.ts');

after(() => {
 sdk.db.close();
 rmSync(root, {recursive: true, force: true});
});

test('SDK_FEATURES registers the 4 wide orthogonal feature flags', () => {
 for (const f of ['sdk.containers', 'sdk.scoped-proxy', 'sdk.storage', 'web.shell-primitives']) {
  assert.ok(sdk.SDK_FEATURES.includes(f), `missing feature ${f}`);
  assert.equal(sdk.supportsSdk(f), true);
 }
});

test('runReadOnlyContainer enforces locked security flags, caps, path traversal checks, and runner injection', async () => {
 const task = {
  id: 'task-ro-001',
  space_id: 'private',
  origin: JSON.stringify({platform: 'dashboard'}),
  session_key: 'sess-ro-001',
 };
 const expectedWorkspace = sdk.workspaceOf(task);
 const expectedSession = sdk.sessionHome(task);
 mkdirSync(expectedWorkspace, {recursive: true});
 mkdirSync(expectedSession, {recursive: true});

 let captured = null;
 const res = await sdk.runReadOnlyContainer({
  task,
  mount: 'workspace',
  workdir: '/workspace/repo/sub',
  image: 'acme-analyzer:1',
  cmd: ['check', '--json'],
  env: {LC_ALL: 'C'},
  memoryMb: 2048,
  pidsLimit: 999,
  timeoutMs: 120_000,
  runner: async input => {
   captured = input;
   return {ok: true, code: 0, stdout: '{"clean":true}', stderr: ''};
  },
 });

 assert.deepEqual(res, {ok: true, code: 0, stdout: '{"clean":true}', stderr: ''});
 assert.ok(captured);
 assert.equal(captured.containerMount, '/workspace');
 assert.equal(captured.hostMount, expectedWorkspace);
 assert.equal(captured.containerWorkdir, '/workspace/repo/sub');
 assert.equal(captured.timeoutMs, 60_000);

 const args = captured.dockerArgs;
 assert.equal(args[0], 'run');
 assert.ok(args.includes('--pull=never'));
 assert.ok(args.includes('--rm'));
 assert.ok(args.includes('--init'));
 assert.ok(args.includes('--read-only'));
 assert.equal(args[args.indexOf('--network') + 1], 'none');
 assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL');
 assert.equal(args[args.indexOf('--security-opt') + 1], 'no-new-privileges');
 assert.equal(args[args.indexOf('--user') + 1], '10001:10001');
 assert.equal(args[args.indexOf('--memory') + 1], '512m');
 assert.equal(args[args.indexOf('--pids-limit') + 1], '128');
 assert.equal(args[args.indexOf('-v') + 1], `${expectedWorkspace}:/workspace:ro`);
 assert.equal(args[args.indexOf('-w') + 1], '/workspace/repo/sub');
 assert.ok(!args.join(' ').includes('SUPER_SECRET_HOST_ENV'));
 assert.ok(!args.join(' ').includes('host-only-secret-value'));

 // Infer session mount from workdir
 const sessionCmd = sdk.buildReadOnlyContainerArgs({
  task,
  workdir: '/session/work',
  image: 'acme-analyzer:1',
  cmd: ['ls'],
 });
 assert.equal(sessionCmd.containerMount, '/session');
 assert.equal(sessionCmd.hostMount, expectedSession);
 assert.equal(sessionCmd.dockerArgs[sessionCmd.dockerArgs.indexOf('-v') + 1], `${expectedSession}:/session:ro`);

 // Reject traversal, mismatched mount, invalid images, and credential-like env names
 for (const badWorkdir of ['/workspace/../etc', '/etc/passwd', '/workspace/a/../b', 'workspace/a', '/workspace/./a', '/workspace\\a']) {
  assert.throws(() => sdk.buildReadOnlyContainerArgs({
   task,
   workdir: badWorkdir,
   image: 'acme-analyzer:1',
   cmd: ['true'],
  }), /workdir/i, `expected rejection for ${badWorkdir}`);
 }
 assert.throws(() => sdk.buildReadOnlyContainerArgs({
  task,
  mount: 'workspace',
  workdir: '/session/sub',
  image: 'acme-analyzer:1',
  cmd: ['true'],
 }), /match mount/i);
 assert.throws(() => sdk.buildReadOnlyContainerArgs({
  task,
  image: '--privileged',
  cmd: ['true'],
 }), /image/i);
 assert.throws(() => sdk.buildReadOnlyContainerArgs({
  task,
  image: 'acme-analyzer:1',
  cmd: ['true'],
  env: {GITHUB_TOKEN: 'secret'},
 }), /Disallowed/i);
});

test('createScopedHttpProxy enforces streaming, single-use tickets, origin/path/method allowlists, header injection, inspection, and disconnect abort', async () => {
 let upstreamRequests = 0;
 let lastUpstreamAuth = '';
 let lastUpstreamCustom = '';
 let lastUpstreamBody = '';
 let slowAborted = false;
 let releaseSlow = null;

 const upstream = http.createServer((req, res) => {
  upstreamRequests++;
  lastUpstreamAuth = String(req.headers.authorization || '');
  lastUpstreamCustom = String(req.headers['x-injected'] || '');
  if (req.url === '/v1/slow') {
   res.writeHead(200, {'content-type': 'text/plain'});
   res.write('chunk-1\n');
   req.on('close', () => {
    if (!res.writableEnded) slowAborted = true;
   });
   releaseSlow = () => {
    if (!res.destroyed) {
     res.write('chunk-2\n');
     res.end();
    }
   };
   return;
  }
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
   lastUpstreamBody = Buffer.concat(chunks).toString('utf8');
   res.writeHead(200, {'content-type': 'application/json', 'x-upstream-echo': req.url || ''});
   res.end(JSON.stringify({
    method: req.method,
    url: req.url,
    bytes: lastUpstreamBody.length,
    hadProxyTicketHeader: Boolean(req.headers['x-proxy-ticket']),
   }));
  });
 });

 await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
 const upstreamPort = upstream.address().port;
 const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
 const proxy = await sdk.createScopedHttpProxy({host: '127.0.0.1', port: 0, maxConcurrent: 2});

 try {
  // 1. Missing ticket -> 401 + Connection: close
  const noAuth = await fetch(`${proxy.url}/v1/items`);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get('connection'), 'close');

  // 2. Single-use ticket: streaming POST + header injection + second use rejected
  const secretToken = 'Bearer host_secret_token_9876543210';
  const single = proxy.issueTicket({
   ttlMs: 30_000,
   maxUses: 1,
   allowedOrigins: [upstreamOrigin],
   allowedPaths: ['/v1/items/'],
   allowedMethods: ['POST'],
   injectHeaders: {authorization: secretToken, 'x-injected': 'from-host'},
  });
  const payload = 'stream-line\n'.repeat(4096);
  const first = await fetch(`${proxy.url}/v1/items/upload?k=1`, {
   method: 'POST',
   headers: {
    authorization: `Bearer ${single.token}`,
    'content-type': 'text/plain',
   },
   body: payload,
  });
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.equal(firstJson.method, 'POST');
  assert.equal(firstJson.bytes, payload.length);
  assert.equal(firstJson.hadProxyTicketHeader, false);
  assert.equal(lastUpstreamAuth, secretToken);
  assert.equal(lastUpstreamCustom, 'from-host');
  assert.equal(lastUpstreamBody, payload);

  // Second request with the same single-use ticket must be rejected (403, Connection: close)
  const second = await fetch(`${proxy.url}/v1/items/upload`, {
   method: 'POST',
   headers: {authorization: `Bearer ${single.token}`},
   body: 'again',
  });
  assert.equal(second.status, 403);
  assert.equal(second.headers.get('connection'), 'close');

  // 3. Origin, path, traversal, method, and onInspect denials
  const multi = proxy.issueTicket({
   ttlMs: 30_000,
   maxUses: 10,
   allowedOrigins: [upstreamOrigin],
   allowedPaths: ['/v1/allowed', /^\/v1\/slow$/],
   allowedMethods: ['GET'],
   injectHeaders: {authorization: 'Bearer multi_secret_abcdef123456'},
   onInspect: ctx => {
    if (ctx.path.includes('deny=1')) return {allow: false, statusCode: 403, reason: 'denied by hook'};
    return {allow: true, extraHeaders: {'x-injected': 'hook-override'}};
   },
  });

  // Sanitize redacts active ticket and injected secret
  const scrubbed = proxy.sanitize(`err token=${multi.token} auth=Bearer multi_secret_abcdef123456`);
  assert.ok(!scrubbed.includes(multi.token));
  assert.ok(!scrubbed.includes('multi_secret_abcdef123456'));

  // Disallowed origin via x-proxy-target
  const badOrigin = await fetch(`${proxy.url}/v1/allowed`, {
   headers: {'x-proxy-ticket': multi.token, 'x-proxy-target': 'http://127.0.0.1:9/v1/allowed'},
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get('connection'), 'close');

  // Disallowed path and traversal
  for (const p of ['/v1/other', '/v1/allowed/extra', '/v1/allowed/../secret', '/v1/%2e%2e/secret']) {
   const badPath = await fetch(`${proxy.url}${p}`, {headers: {'x-proxy-ticket': multi.token}});
   assert.equal(badPath.status, 403, `expected 403 for ${p}`);
   assert.equal(badPath.headers.get('connection'), 'close');
  }

  // Disallowed method
  const badMethod = await fetch(`${proxy.url}/v1/allowed`, {
   method: 'DELETE',
   headers: {'x-proxy-ticket': multi.token},
  });
  assert.equal(badMethod.status, 403);

  // Denied by onInspect
  const hookDenied = await fetch(`${proxy.url}/v1/allowed?deny=1`, {
   headers: {'x-proxy-ticket': multi.token},
  });
  assert.equal(hookDenied.status, 403);
  assert.match(await hookDenied.text(), /denied by hook/);

  // Allowed by onInspect with extraHeaders override
  const hookOk = await fetch(`${proxy.url}/v1/allowed`, {
   headers: {'x-proxy-ticket': multi.token},
  });
  assert.equal(hookOk.status, 200);
  assert.equal(lastUpstreamCustom, 'hook-override');

  // 4. Client disconnect immediately aborts upstream stream
  const countBefore = upstreamRequests;
  await new Promise((resolve, reject) => {
   const clientReq = http.request(`${proxy.url}/v1/slow`, {
    headers: {'x-proxy-ticket': multi.token},
   }, clientRes => {
    clientRes.once('data', chunk => {
     assert.equal(chunk.toString('utf8'), 'chunk-1\n');
     clientReq.destroy();
     setTimeout(resolve, 120);
    });
   });
   clientReq.on('error', () => {});
   clientReq.end();
   setTimeout(() => reject(new Error('slow stream did not start')), 2000).unref();
  });
  assert.equal(upstreamRequests, countBefore + 1);
  assert.equal(slowAborted, true);
  assert.equal(proxy.inFlightCount(), 0);
  multi.revoke();
  assert.equal(proxy.activeTicketCount(), 0);
 } finally {
  releaseSlow?.();
  await proxy.close();
  await new Promise(resolve => upstream.close(resolve));
 }
});

test('createExtensionStore provides namespace isolation, prefix listing, and atomic transactional update', () => {
 const storeA = sdk.createExtensionStore('plugin-alpha');
 const storeB = sdk.createExtensionStore('plugin-beta');

 storeA.set('config', {theme: 'dark'});
 storeA.set('items/100%_done', {ok: true});
 storeA.set('items/a_b', {ok: true});
 storeA.set('other/key', 42);
 storeB.set('config', {theme: 'light'});

 // Strict namespace isolation
 assert.deepEqual(storeA.get('config'), {theme: 'dark'});
 assert.deepEqual(storeB.get('config'), {theme: 'light'});
 assert.equal(storeB.get('other/key'), undefined);
 assert.equal(storeB.get('other/key', 'fallback'), 'fallback');

 // Prefix listing with SQL LIKE wildcard escaping
 assert.deepEqual(storeA.list('items/100%').map(e => e.key), ['items/100%_done']);
 assert.deepEqual(storeA.list('items/').map(e => e.key), ['items/100%_done', 'items/a_b']);
 assert.deepEqual(storeB.list().map(e => e.key), ['config']);

 // Atomic read-modify-write & rollback on error
 assert.equal(storeA.update('counter', n => (Number(n) || 0) + 1), 1);
 assert.equal(storeA.update('counter', n => (Number(n) || 0) + 5), 6);
 assert.throws(() => storeA.update('counter', () => { throw new Error('boom'); }), /boom/);
 assert.equal(storeA.get('counter'), 6);

 // Nested transaction (SAVEPOINT) works inside an outer BEGIN/COMMIT
 sdk.db.exec('BEGIN');
 try {
  const next = storeA.update('counter', n => Number(n) + 10);
  assert.equal(next, 16);
  sdk.db.exec('COMMIT');
 } catch (e) {
  sdk.db.exec('ROLLBACK');
  throw e;
 }
 assert.equal(storeA.get('counter'), 16);

 // Delete and update -> undefined
 assert.equal(storeA.del('other/key'), true);
 assert.equal(storeA.del('other/key'), false);
 storeA.update('counter', () => undefined);
 assert.equal(storeA.get('counter'), undefined);

 // Invalid pluginId rejected
 assert.throws(() => sdk.createExtensionStore('../escape'), /Invalid pluginId/);
});

test('recordExtensionAudit redacts sensitive fields/tokens and scopes events by task/space', () => {
 const taskId = 'task-audit-123';
 const ts = sdk.now();
 sdk.db.prepare(
  'INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
 ).run(taskId, 'private', 'Audit test', 'test', 'running', 'work', '{}', ts, ts);

 const fakeGh = 'ghp_' + '1234567890abcdefghij1234567890';
 const rec = sdk.recordExtensionAudit('acme-audit', {
  actor: 'alice',
  taskId,
  action: 'token.exchange',
  summary: `Exchanged key ${fakeGh} for workspace`,
  detail: {
   endpoint: '/v1/exchange',
   apiKey: 'sk-supersecretkeyvalue1234567890',
   nested: {password: 'hunter2', note: 'safe text'},
  },
 });

 assert.equal(rec.kind, 'audit:acme-audit');
 assert.equal(rec.spaceId, 'private');
 assert.equal(rec.taskId, taskId);
 assert.ok(!rec.message.includes(fakeGh));
 assert.ok(!rec.message.includes('sk-supersecretkeyvalue1234567890'));
 assert.ok(!rec.message.includes('hunter2'));
 assert.equal(rec.detail?.apiKey, '[redacted]');
 assert.equal(rec.detail?.nested?.password, '[redacted]');
 assert.equal(rec.detail?.nested?.note, 'safe text');

 const row = sdk.db.prepare('SELECT space_id, task_id, kind, message FROM events WHERE kind=? ORDER BY id DESC LIMIT 1').get('audit:acme-audit');
 assert.equal(row.space_id, 'private');
 assert.equal(row.task_id, taskId);
 assert.equal(row.message, rec.message);
});

test('applyExtensionNavFilters supports filtering/reordering/relabeling and isolates exceptions fail-closed', () => {
 const base = [
  {kind: 'page', id: 'chat', label: 'Chat', path: 'chat', group: 'primary'},
  {kind: 'page', id: 'overview', label: 'Overview', path: 'overview', group: 'primary', badge: 2},
  {kind: 'page', id: 'tasks', label: 'Tasks', path: 'tasks', group: 'primary'},
  {kind: 'section', id: 'spaces', label: 'Spaces', group: 'spaces'},
  {kind: 'space', id: 'private', label: 'Private', path: 'scene/private', group: 'spaces'},
 ];
 const fakeState = {tasks: [], spaces: []};

 // Zero filters -> identical copy
 assert.deepEqual(applyExtensionNavFilters(base, [], fakeState), base);

 // Hide spaces + tasks, relabel chat, reorder overview first, with throwing & invalid filters in between
 const filtered = applyExtensionNavFilters(base, [
  () => { throw new Error('broken filter'); },
  () => /** @type {any} */ ('not-an-array'),
  items => items
   .filter(i => i.id !== 'spaces' && i.kind !== 'space' && i.id !== 'tasks')
   .map(i => (i.id === 'chat' ? {...i, label: 'Assistant'} : i))
   .reverse(),
 ], fakeState);

 assert.deepEqual(filtered.map(i => `${i.kind}:${i.id}:${i.label}`), [
  'page:overview:Overview',
  'page:chat:Assistant',
 ]);
 assert.equal(filtered[0].badge, 2);
});
