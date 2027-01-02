import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {
 existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
 statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import fastify from 'fastify';
import cookie from '@fastify/cookie';

const tmp = mkdtempSync(join(tmpdir(), 'herald-sec-hardening-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 publicUrl: 'https://example.invalid',
 timezone: {id: 'Asia/Shanghai', label: 'UTC+8'},
 agent: {name: 'Agent'},
 owner: {name: 'Owner'},
 github: {account: 'owner-acct'},
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32));

const {db, now, saveCredential} = await import('../core/store.ts');
db.exec('PRAGMA foreign_keys=OFF');
const {artifactRoutes, createTempDownload, pruneTempDownloads} = await import('../core/api/artifacts.ts');
const {ensureDirIn, writeFileIn, readFileIn} = await import('../core/container/files.ts');
const {inWorkspace, issueKey} = await import('../channels/cli/accounts.ts');
const {fileRoutes} = await import('../channels/cli/files.ts');
const {loginRoutes} = await import('../channels/cli/login.ts');
const {can, ownerApprovedConfig} = await import('../core/access/policy.ts');
const {secretAction, secret, saveSecret} = await import('../core/broker/secrets.ts');
const {decideApproval} = await import('../core/access/approvals.ts');
const {opsTool} = await import('../core/broker/ops.ts');
const {normalizeApiPath} = await import('../core/tools/github.ts');
const {normalizeGitlabPath, safeArchiveName, assertSafeTarListing} = await import('../core/tools/gitlab.ts');
const {isDashboardOwner, ownerSpoke} = await import('../core/access/who.ts');
const {authenticated, startSession} = await import('../core/api/auth.ts');
const {usersRoutes} = await import('../core/api/users.ts');
const {chatRoutes} = await import('../core/api/chat.ts');

test.after(() => {
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

test('temp downloads copy to control/downloads, reject symlinks, and unlink on prune', async () => {
 const ws = join(tmp, 'data/spaces/private/workspace');
 mkdirSync(ws, {recursive: true});
 const src = join(ws, 'report.bin');
 writeFileSync(src, Buffer.from('original-content'));

 const sym = join(ws, 'evil-link.bin');
 symlinkSync(src, sym);
 assert.throws(() => createTempDownload(sym, 'evil.bin', 16, 1));

 const dl = createTempDownload(src, 'report.bin', 16, 1);
 const row = db.prepare('SELECT path FROM temp_downloads WHERE token=?').get(dl.token);
 assert.ok(row.path.includes(join('control', 'downloads', dl.token)));
 assert.notEqual(row.path, src);

 // Replacing original source file after creating link must not affect served copy.
 unlinkSync(src);
 symlinkSync(process.env.HERALD_KEY, src);

 const app = fastify();
 artifactRoutes(app);
 const ok = await app.inject({url: new URL(dl.url).pathname});
 assert.equal(ok.statusCode, 200);
 assert.equal(ok.body, 'original-content');

 // Replacing copy with symlink must be rejected via O_NOFOLLOW.
 unlinkSync(row.path);
 symlinkSync(process.env.HERALD_KEY, row.path);
 const blocked = await app.inject({url: new URL(dl.url).pathname});
 assert.equal(blocked.statusCode, 404);

 // Restore regular file, expire, and confirm prune unlinks it and removes DB row.
 unlinkSync(row.path);
 writeFileSync(row.path, 'to-be-pruned');
 db.prepare('UPDATE temp_downloads SET expires=? WHERE token=?').run('2020-01-01T00:00:00.000Z', dl.token);
 assert.equal(pruneTempDownloads(), 1);
 assert.equal(existsSync(row.path), false);
 assert.equal(db.prepare('SELECT token FROM temp_downloads WHERE token=?').get(dl.token), undefined);
 await app.close();
});

test('container/files helpers work cleanly on current OS and block symlinks', () => {
 const base = join(tmp, 'cf-base');
 mkdirSync(base, {recursive: true});
 const dir = ensureDirIn(base, 'sub/nested');
 assert.ok(existsSync(dir.path));
 writeFileIn(base, 'sub/nested/a.txt', 'hello');
 assert.equal(readFileIn([base], join(base, 'sub/nested/a.txt')).toString(), 'hello');
 symlinkSync(process.env.HERALD_KEY, join(base, 'sub/escape'));
 assert.throws(() => readFileIn([base], join(base, 'sub/escape')));
 assert.throws(() => writeFileIn(base, 'sub/escape', 'bad'));
 assert.throws(() => ensureDirIn(base, 'sub/escape'));
});

test('CLI inWorkspace rejects symlinks, concurrent uploads serialize safely, and listing ignores dangling symlinks', async () => {
 const userId = 'u_sec1';
 db.prepare("INSERT INTO cli_users(id,name,role,status,daily,created) VALUES(?, 'Sec', 'friend', 'active', 100, ?)").run(userId, now());
 const key = issueKey(userId, 'test');
 const user = {id: userId, role: 'friend'};
 const ws = join(tmp, 'data/spaces/guest/workspace', userId);
 mkdirSync(ws, {recursive: true});

 const outside = join(tmp, 'outside-dir');
 mkdirSync(outside, {recursive: true});
 symlinkSync(outside, join(ws, 'escape'));
 assert.throws(() => inWorkspace(user, 'escape/pwn.txt'), e => e.statusCode === 403);
 assert.throws(() => inWorkspace(user, 'escape/sub/pwn.txt'), e => e.statusCode === 403);
 assert.throws(() => inWorkspace(user, 'foo\\bar'), e => e.statusCode === 400);

 // Dangling symlink in workspace must not crash listing.
 symlinkSync(join(tmp, 'nonexistent-target'), join(ws, 'dangling'));
 writeFileSync(join(ws, 'visible.txt'), 'ok');

 const app = fastify();
 fileRoutes(app);
 const auth = {authorization: `Bearer ${key}`};

 const listed = await app.inject({url: '/api/cli/files', headers: auth});
 assert.equal(listed.statusCode, 200);
 const names = listed.json().map(e => e.name);
 assert.ok(names.includes('visible.txt'));
 assert.ok(!names.includes('dangling'));

 // Symlinked .part must be rejected by both GET and PUT.
 symlinkSync(join(tmp, 'target-part'), join(ws, 'sym.txt.part'));
 const gSym = await app.inject({url: '/api/cli/upload?path=sym.txt', headers: auth});
 assert.equal(gSym.statusCode, 403);
 const pSym = await app.inject({
  method: 'PUT',
  url: '/api/cli/upload?path=sym.txt&offset=0&total=4',
  headers: {...auth, 'content-type': 'application/octet-stream'},
  payload: Buffer.from('abcd'),
 });
 assert.equal(pSym.statusCode, 403);

 // Concurrent uploads at offset=0: exactly one wins, second gets 409/serializes without corruption.
 const [r1, r2] = await Promise.all([
  app.inject({
   method: 'PUT',
   url: '/api/cli/upload?path=race.bin&offset=0&total=8',
   headers: {...auth, 'content-type': 'application/octet-stream'},
   payload: Buffer.from('1234'),
  }),
  app.inject({
   method: 'PUT',
   url: '/api/cli/upload?path=race.bin&offset=0&total=8',
   headers: {...auth, 'content-type': 'application/octet-stream'},
   payload: Buffer.from('5678'),
  }),
 ]);
 const codes = [r1.statusCode, r2.statusCode].sort();
 assert.deepEqual(codes, [200, 409]);
 assert.equal(statSync(join(ws, 'race.bin.part')).size, 4);

 const r3 = await app.inject({
  method: 'PUT',
  url: '/api/cli/upload?path=race.bin&offset=4&total=8',
  headers: {...auth, 'content-type': 'application/octet-stream'},
  payload: Buffer.from('WXYZ'),
 });
 assert.equal(r3.statusCode, 200);
 assert.equal(readFileSync(join(ws, 'race.bin')).length, 8);
 await app.close();
});

test('credential approval binds old and new field values and detects a concurrent fill', async t => {
 t.mock.timers.enable({apis: ['setTimeout']});
 const task = {id: 'secret-race', space_id: 'c1', mode: 'work', attempts: 1, approved: now(),
  origin: JSON.stringify({ownerApproved: true, approvedBy: 'owner', senderId: 'member', chatId: 'room'})};
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,attempts,origin,approved,created,updated) VALUES(?,?,'Secret','save','running','work',1,?,?,?,?)")
  .run(task.id, task.space_id, task.origin, task.approved, now(), now());
 const name = 'approval-race';
 await secretAction({task}, {name, op: 'define', fields: [{key: 'first'}, {key: 'second'}]});
 saveSecret(name, {first: 'old-marker'}, 'fixture');
 const submit = values => secretAction({task}, {name, op: 'save', values}).catch(e => e);
 const pending = () => db.prepare("SELECT id,summary FROM op_approvals WHERE task_id=? AND tool='secret' AND status='pending'").get(task.id);
 const patch = {first: 'next-marker', second: 'fill-marker'};

 // An approved operation has not yet been claimed by its polling worker.
 const initial = submit(patch);
 const approved = pending();
 assert.ok(approved);
 assert.ok(!approved.summary.includes('marker'));
 decideApproval(approved.id, true);
 const retry = submit({...patch, second: 'different-marker'});
 const fresh = pending();
 assert.ok(fresh && fresh.id !== approved.id, 'a changed field requires another decision');
 decideApproval(fresh.id, false);
 saveSecret(name, {second: 'concurrent-marker'}, 'fixture');
 t.mock.timers.tick(3000);
 assert.equal((await initial).statusCode, 409);
 assert.ok((await retry) instanceof Error);
 assert.equal(secret(name, 'first'), 'old-marker');
 assert.equal(secret(name, 'second'), 'concurrent-marker');

 // A replacement of the old value during approval invalidates a retry with the same patch.
 const waiting = submit(patch);
 decideApproval(pending().id, true);
 saveSecret(name, {first: 'newer-marker'}, 'fixture');
 const stale = submit(patch);
 assert.ok(pending(), 'changing the prior value changes the scope of approval');
 decideApproval(pending().id, false);
 t.mock.timers.tick(3000);
 assert.equal((await waiting).statusCode, 409);
 assert.ok((await stale) instanceof Error);
 assert.equal(secret(name, 'first'), 'newer-marker');

 // Reordering keys leaves one valid decision for the same normalized patch.
 const original = submit(patch);
 decideApproval(pending().id, true);
 const reordered = submit({second: patch.second, first: ' ' + patch.first + ' '});
 assert.equal(pending(), undefined);
 assert.equal((await reordered).ok, true);
 t.mock.timers.tick(3000);
 assert.equal((await original).statusCode, 409);
 assert.equal(secret(name, 'first'), patch.first);
 assert.equal(secret(name, 'second'), patch.second);
 assert.equal(db.prepare("SELECT 1 FROM events WHERE message LIKE '%-marker%' LIMIT 1").get(), undefined);
});

test('ownerApproved can save new secrets (overwrite asks approval) but cannot remove; owner group-chat preserved', async t => {
 const ownerGrp = {id: 'to1', space_id: 'c1', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: true, isPrivate: false, chatId: 'oc_g'})};
 const approved = {id: 'ta1', space_id: 'c1', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: false, ownerApproved: true, isPrivate: false, chatId: 'oc_g'})};

 assert.equal(ownerApprovedConfig({action: 'secret', op: 'save'}), true);
 assert.equal(ownerApprovedConfig({action: 'secret', op: 'define'}), true);
 assert.equal(ownerApprovedConfig({action: 'secret', op: 'define', drop: ['account']}), false);
 assert.equal(ownerApprovedConfig({action: 'secret', op: 'list'}), true);
 assert.equal(ownerApprovedConfig({action: 'secret', op: 'remove'}), false);
 assert.equal(ownerApprovedConfig({action: 'extension', op: 'list'}), false);

 assert.equal(can(ownerGrp, 'config.change', {body: {action: 'secret', op: 'list'}}), null);
 assert.equal(can(approved, 'config.change', {body: {action: 'secret', op: 'save', name: 'x'}}), null);
 assert.ok(can(approved, 'config.change', {body: {action: 'secret', op: 'remove', name: 'x'}}) !== null);

 await assert.rejects(() => secretAction({task: approved}, {op: 'remove', name: 'x'}), e => e.statusCode === 403);
 assert.equal((await secretAction({task: approved}, {op: 'save', name: 'approved-new', value: 'v1'})).ok, true);
 const change = {op: 'define', name: 'approved-new', fields: [{key: 'account', label: 'Account'}]};
 await secretAction({task: approved}, change);
 const removeField = {...change, drop: ['value']};
 await assert.rejects(() => secretAction({task: approved}, removeField), e => e.statusCode === 403);
 assert.equal(secret('approved-new'), 'v1');
 db.prepare("INSERT OR REPLACE INTO tasks(id,space_id,title,prompt,status,mode,attempts,origin,created,updated,session_key) VALUES('ta1','c1','A','p','running','work',1,?,?,?,?)")
  .run(approved.origin, now(), now(), 'sk_ta1');
 approved.attempts = 1;
 // Overwriting an existing non-empty field on ownerApproved creates an op_approval request instead of writing silently.
 t.mock.timers.enable({apis: ['setTimeout']});
 const overwritePromise = secretAction({task: approved}, {op: 'save', name: 'approved-new', value: 'v2'}).catch(e => e);
 const pendingOverwrite = db.prepare("SELECT * FROM op_approvals WHERE task_id='ta1' AND tool='secret' AND status='pending'").get();
 assert.ok(pendingOverwrite, 'overwriting an existing secret field must create a pending approval');
 decideApproval(pendingOverwrite.id, false);
 t.mock.timers.tick(3000);
 const overwriteErr = await overwritePromise;
 t.mock.timers.reset();
 assert.ok(overwriteErr instanceof Error, 'rejected overwrite must reject');
 assert.equal(secret('approved-new'), 'v1');
 await secretAction({task: ownerGrp}, removeField);
 assert.equal(secret('approved-new'), null);
 assert.ok(Array.isArray((await secretAction({task: ownerGrp}, {op: 'list'})).secrets));
});

test('GitHub/GitLab reject encoded traversal and GitLab archive rejects bad names and symlinks', () => {
 for (const fn of [normalizeApiPath, normalizeGitlabPath]) {
  assert.throws(() => fn('/repos/o/r/%2e%2e/secrets'), e => e.statusCode === 400);
  assert.throws(() => fn('/repos/o/r/foo%2fbar'), e => e.statusCode === 400);
  assert.throws(() => fn('/repos/o/r/foo%5cbar'), e => e.statusCode === 400);
  assert.throws(() => fn('/repos/o/r/foo%2E%2E/bar'), e => e.statusCode === 400);
  assert.throws(() => fn('/repos/o/r/../other'), e => e.statusCode === 400);
 }
 assert.equal(normalizeApiPath('/repos/o/r/contents/a/b.txt'), '/repos/o/r/contents/a/b.txt');
 assert.equal(normalizeGitlabPath('/projects/1/repository/commits'), '/projects/1/repository/commits');

 assert.throws(() => safeArchiveName('.', '/projects/1'), e => e.statusCode === 400);
 assert.throws(() => safeArchiveName('..', '/projects/1'), e => e.statusCode === 400);
 assert.throws(() => safeArchiveName('', '/projects/1'), e => e.statusCode === 400);
 assert.throws(() => safeArchiveName('a/b', '/projects/1'), e => e.statusCode === 400);
 assert.throws(() => safeArchiveName('a\\b', '/projects/1'), e => e.statusCode === 400);
 assert.equal(safeArchiveName('my-repo', '/projects/1', 'main'), 'my-repo-main');

 assert.throws(() => assertSafeTarListing('repo/ok.txt\nrepo/../evil', '-rw-r--r-- root/root 1 2026-01-01 repo/ok.txt\n'));
 assert.throws(() => assertSafeTarListing('repo/link', 'lrwxrwxrwx root/root 0 2026-01-01 repo/link -> /etc/passwd\n'));
 assert.throws(() => assertSafeTarListing('repo/hard', 'hrw-r--r-- root/root 0 2026-01-01 repo/hard link to /etc/passwd\n'));
 assert.throws(() => assertSafeTarListing('repo/dev', 'crw-r--r-- root/root 1,3 2026-01-01 repo/dev\n'));
 assert.doesNotThrow(() => assertSafeTarListing('repo/\nrepo/src/a.txt\n', 'drwxr-xr-x 0/0 0 2026-01-01 repo/\n-rw-r--r-- 0/0 5 2026-01-01 repo/src/a.txt\n'));

 // Verify real tar archive with symlink is caught.
 const tarDir = join(tmp, 'tar-test');
 mkdirSync(join(tarDir, 'pkg'), {recursive: true});
 symlinkSync('/etc/passwd', join(tarDir, 'pkg', 'evil'));
 const tgz = join(tarDir, 'evil.tgz');
 execFileSync('tar', ['-czf', tgz, '-C', tarDir, 'pkg']);
 const names = execFileSync('tar', ['-tzf', tgz], {encoding: 'utf8'});
 const verbose = execFileSync('tar', ['-tvzf', tgz], {encoding: 'utf8'});
 assert.throws(() => assertSafeTarListing(names, verbose));
});

test('Feishu OAuth sets HttpOnly SameSite=Lax state cookie, rejects mismatch, enforces auth on bind, and bounds maps', async () => {
 saveCredential('private', 'feishu_login', {appId: 'cli_test', appSecret: 'sec_test', ownerOpenId: 'ou_owner'});
 const app = fastify();
 loginRoutes(app);

 const start = await app.inject({url: '/api/auth/feishu/start?purpose=dashboard'});
 assert.equal(start.statusCode, 302);
 const setCookie = String(start.headers['set-cookie'] || '');
 assert.match(setCookie, /oauth_state=/);
 assert.match(setCookie, /HttpOnly/i);
 assert.match(setCookie, /SameSite=Lax/i);
 const state = new URL(start.headers.location).searchParams.get('state');
 assert.ok(state);

 // Missing cookie -> 403 CSRF rejection
 const noCookie = await app.inject({url: `/api/auth/feishu/callback?state=${encodeURIComponent(state)}&code=dummy`});
 assert.equal(noCookie.statusCode, 403);
 assert.match(String(noCookie.headers['set-cookie'] || ''), /Max-Age=0/);

 // Bind without auth -> 401
 const bindUnauth = await app.inject({url: '/api/auth/feishu/start?purpose=bind'});
 assert.equal(bindUnauth.statusCode, 401);

 // Bounded CLI logins map evicts oldest beyond 1000
 let firstCode = '';
 for (let i = 0; i < 1005; i++) {
  const r = await app.inject({method: 'POST', url: '/api/cli/login/start'});
  assert.equal(r.statusCode, 200);
  if (i === 0) firstCode = r.json().code;
 }
 const expiredFirst = await app.inject({url: `/api/cli/login/poll?code=${encodeURIComponent(firstCode)}`});
 assert.equal(expiredFirst.json().status, 'expired');
 // Verify valid CLI login start returns pollSecret and poll enforces it.
 const cliStart = await app.inject({method: 'POST', url: '/api/cli/login/start'});
 assert.equal(cliStart.statusCode, 200);
 const {code: cliCode, pollSecret, url: cliUrl} = cliStart.json();
 assert.ok(pollSecret && !cliUrl.includes(pollSecret));
 assert.equal((await app.inject({url: `/api/cli/login/poll?code=${encodeURIComponent(cliCode)}`})).statusCode, 403);
 assert.equal((await app.inject({url: `/api/cli/login/poll?code=${encodeURIComponent(cliCode)}&poll=wrong`})).statusCode, 403);
 assert.equal((await app.inject({url: `/api/cli/login/poll?code=${encodeURIComponent(cliCode)}&poll=${encodeURIComponent(pollSecret)}`})).json().status, 'pending');
 await app.close();
});

test('ops blocks temp_downloads SQL and wraps SELECT with LIMIT', async () => {
 const ownerTask = {id: 'op1', space_id: 'private', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: true, isPrivate: true, chatId: 'oc_p'})};
 await assert.rejects(() => opsTool({task: ownerTask}, {action: 'sql', query: 'SELECT * FROM temp_downloads'}), e => e.statusCode === 403);
 await assert.rejects(() => opsTool({task: ownerTask}, {action: 'sql', query: 'SELECT 1; SELECT 2'}), e => e.statusCode === 400);

 // Seed 5 rows and verify trailing semicolon works and LIMIT caps returned rows.
 db.exec('CREATE TABLE IF NOT EXISTS _sec_test_rows(n INTEGER)');
 for (let i = 1; i <= 5; i++) db.prepare('INSERT INTO _sec_test_rows(n) VALUES(?)').run(i);
 const sqlRes = await opsTool({task: ownerTask}, {action: 'sql', query: 'SELECT n FROM _sec_test_rows;', limit: 2});
 assert.equal(sqlRes.count, 2);
 assert.equal(sqlRes.rows.length, 2);
});

test('isDashboardOwner rejects non-owner origins, ops blocks users/user_identities', async () => {
 assert.equal(isDashboardOwner({platform: 'dashboard'}), true);
 assert.equal(isDashboardOwner({platform: 'dashboard', userId: 'owner'}), true);
 assert.equal(isDashboardOwner({platform: 'dashboard', isOwner: false}), false);
 assert.equal(isDashboardOwner({platform: 'dashboard', userId: 'u1'}), false);
 assert.equal(ownerSpoke({mode: 'work', origin: JSON.stringify({platform: 'dashboard', isOwner: false})}), false);
 assert.equal(ownerSpoke({mode: 'work', origin: JSON.stringify({platform: 'dashboard', userId: 'u1'})}), false);

 const ownerTask = {id: 'op2', space_id: 'private', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: true, isPrivate: true, chatId: 'oc_p'})};
 await assert.rejects(() => opsTool({task: ownerTask}, {action: 'sql', query: 'SELECT * FROM users'}), e => e.statusCode === 403);
 await assert.rejects(() => opsTool({task: ownerTask}, {action: 'sql', query: 'SELECT * FROM user_identities'}), e => e.statusCode === 403);
});

test('main thread rejects member with 403, presence ignores non-owner, and PATCH /api/users revokes sessions', async () => {
 const app = fastify();
 app.register(cookie);
 app.addHook('onRequest', async (req) => { authenticated(req); });
 app.setErrorHandler((err, _req, reply) => reply.code(err.statusCode || 500).send({error: err.message}));
 await usersRoutes(app);
 chatRoutes(app);
 app.get('/api/test-sess', async (req, reply) => {
  startSession(reply, String(req.query.user || 'owner'));
  return {ok: true};
 });
 await app.ready();

 const ownerTok = String((await app.inject({url: '/api/test-sess?user=owner'})).headers['set-cookie']).split(';')[0].split('=')[1];
 const created = await app.inject({
  method: 'POST',
  url: '/api/users',
  cookies: {herald: ownerTok},
  payload: {username: 'sec-member', displayName: 'Sec Member', role: 'member', password: 'strong-password-12345', spaces: ['private']},
 });
 assert.equal(created.statusCode, 201);
 const memId = created.json().user.id;
 const memTok = String((await app.inject({url: `/api/test-sess?user=${memId}`})).headers['set-cookie']).split(';')[0].split('=')[1];

 // Member must be denied from posting to main thread even if granted private space.
 const mainPost = await app.inject({
  method: 'POST',
  url: '/api/chat/threads/main/messages',
  cookies: {herald: memTok},
  payload: {text: 'hijack attempt'},
 });
 assert.equal(mainPost.statusCode, 403);

 // Presence heartbeat ignored for non-owner.
 const pres = await app.inject({
  method: 'POST',
  url: '/api/chat/presence',
  cookies: {herald: memTok},
  payload: {clientId: 'm1', active: true},
 });
 assert.equal(pres.statusCode, 200);
 assert.equal(pres.json().ignored, true);

 // Role change revokes active sessions.
 const beforeRole = db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id=?').get(memId).c;
 assert.ok(beforeRole >= 1);
 const roleUpd = await app.inject({
  method: 'PATCH',
  url: `/api/users/${memId}`,
  cookies: {herald: ownerTok},
  payload: {role: 'guest'},
 });
 assert.equal(roleUpd.statusCode, 200);
 assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id=?').get(memId).c, 0);

 // Password change also revokes active sessions.
 await app.inject({url: `/api/test-sess?user=${memId}`});
 assert.ok(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id=?').get(memId).c >= 1);
 const pwUpd = await app.inject({
  method: 'PATCH',
  url: `/api/users/${memId}`,
  cookies: {herald: ownerTok},
  payload: {password: 'another-strong-password-67890'},
 });
 assert.equal(pwUpd.statusCode, 200);
 assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id=?').get(memId).c, 0);

 await app.close();
});

test('GET /api/cli/files rejects dotfile and traversal paths via inWorkspace', async () => {
 const userId = 'u_cli_get1';
 db.prepare("INSERT INTO cli_users(id,name,role,status,daily,created) VALUES(?, 'GetSec', 'friend', 'active', 100, ?)").run(userId, now());
 const key = issueKey(userId, 'test-get');
 const ws = join(tmp, 'data/spaces/guest/workspace', userId);
 mkdirSync(ws, {recursive: true});
 writeFileSync(join(ws, '.secret'), 'hidden');
 const app = fastify();
 fileRoutes(app);
 const auth = {authorization: `Bearer ${key}`};
 assert.equal((await app.inject({url: '/api/cli/files?path=.secret', headers: auth})).statusCode, 400);
 assert.equal((await app.inject({url: '/api/cli/files?path=../other', headers: auth})).statusCode, 400);
 assert.equal((await app.inject({url: '/api/cli/files', headers: auth})).statusCode, 200);
 await app.close();
});

test('CLI pollSecret, restricted admin, answerQuestion, shared KB SSE', async () => {
 // CLI login poll URL passes &poll= when server returned pollSecret
 const cliSrc = readFileSync('channels/cli/herald.mjs', 'utf8');
 assert.ok(cliSrc.includes("encodeURIComponent(s.pollSecret)") && cliSrc.includes("&poll="), 'CLI must send &poll= when polling login');

 // Answering a question with approval-like words still only records the answer.
 const {answerQuestion} = await import('../core/broker/inbox.ts');
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,approved) VALUES('t_q1','c1','Q','p','running','work',?,?,?,?,?)")
  .run(JSON.stringify({isOwner: false, isPrivate: false, delegated: true}), now(), now(), 'sk_q1', now());
 db.prepare("INSERT INTO questions(id,task_id,body,created) VALUES('q_ans1','t_q1','ok?',?)").run(now());
 db.prepare("INSERT INTO questions(id,task_id,body,created) VALUES('q_ans2','t_q1','which one?',?)").run(now());
 assert.throws(() => answerQuestion('q_ans', 'x'), e => e.statusCode === 409);
 assert.throws(() => answerQuestion('', 'x'), e => e.statusCode === 400);
 answerQuestion('q_ans1', '允许');
 const qTask = db.prepare('SELECT * FROM tasks WHERE id=?').get('t_q1');
 const qOrigin = JSON.parse(qTask.origin);
 assert.equal(qOrigin.ownerApproved, undefined);
 assert.equal(qOrigin.delegated, true);
 assert.equal(qOrigin.answeredByOwner, true);
 assert.ok(can(qTask, 'config.change', {body: {action: 'secret', op: 'list'}}));

 // Restricted admin (plugin authorize narrows space.read) is blocked from /api/users
 const {setActor} = await import('../core/auth/guard.ts');
 const {extensions} = await import('../core/extensions.ts');
 const restrictExt = {
  id: 'test-restrict',
  dir: tmp,
  authorize: (actor, cap, res) => !(actor.userId === 'u_radmin' && cap === 'space.read' && res?.spaceId === 'private'),
 };
 extensions.push(restrictExt);
 try {
  const rAdmin = fastify();
  rAdmin.register(cookie);
  rAdmin.addHook('onRequest', async (req) => {
   setActor(req, {userId: 'u_radmin', displayName: 'RA', role: 'admin', isOwner: false, spaces: ['c1', 'private']});
  });
  usersRoutes(rAdmin);
  assert.equal((await rAdmin.inject({url: '/api/users'})).statusCode, 403);
  await rAdmin.close();
 } finally {
  const i = extensions.indexOf(restrictExt);
  if (i >= 0) extensions.splice(i, 1);
 }

 // state.ts allows shared KB SSE events for non-owner actors
 const stateSrc = readFileSync('core/api/state.ts', 'utf8');
 assert.ok(stateSrc.includes("kind === 'knowledge' && (!space ? spaces.has('shared') : spaces.has(space))"));

 // messages.ts cancels running task atomically before creating superseded task
 const msgSrc = readFileSync('core/api/chat/messages.ts', 'utf8');
 assert.ok(msgSrc.includes('if (cancelled.changes > 0)'));
});
