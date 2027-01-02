import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import fastify from 'fastify';
import cookie from '@fastify/cookie';

const tmp = mkdtempSync(join(tmpdir(), 'herald-track-d-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_MODE = 'team';
process.env.HERALD_ADMINS = 'ou_team_admin_1';
process.env.HERALD_WEB_DEBOUNCE_MS = '5000';
process.env.HERALD_PROFILE = JSON.stringify({
 mode: 'team',
 admins: ['ou_team_admin_1'],
 publicUrl: 'https://example.invalid',
 timezone: {id: 'Asia/Shanghai', label: 'UTC+8'},
 agent: {name: 'Agent'},
 owner: {name: 'Owner'},
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32));

const {db, now} = await import('../core/store.ts');
const {
 setActor, getActor, requireRole, requireSpaceAccess, spacesForUser,
} = await import('../core/auth/guard.ts');
const {authenticated, authRoutes, startSession, digest, check} = await import('../core/api/auth.ts');
const {usersRoutes} = await import('../core/api/users.ts');
const {chatRoutes} = await import('../core/api/chat.ts');
const {evaluateSafeInterrupt, resetWebDebounceForTests} = await import('../core/api/chat-coalesce.ts');
const {recordWebPresence, sseClientConnected, sseClientDisconnected, isOwnerActiveWeb, resetWebPresenceForTests} = await import('../core/api/presence.ts');
const {isAdminId} = await import('../core/access/who.ts');
const {pickNext} = await import('../core/tasks/dispatch.ts');
const {continuity} = await import('../core/tasks/continuity.ts');
const {resolveReplyTarget} = await import('../core/broker/routes/messages.ts');
const {running} = await import('../core/tasks/lifecycle.ts');
const {tools: extTools} = await import('../core/extension-loader.ts');

// Seed an extra company space for RBAC scoping tests.
db.prepare("INSERT OR IGNORE INTO spaces(id, name, kind, created, platform, position) VALUES('team-a', 'Team A', 'company', ?, 'feishu', 10)").run(now());
db.prepare("INSERT OR IGNORE INTO spaces(id, name, kind, created, platform, position) VALUES('team-b', 'Team B', 'company', ?, 'feishu', 11)").run(now());

function buildApp() {
 const app = fastify();
 app.register(cookie);
 app.addHook('onRequest', async (req) => {
  authenticated(req);
 });
 app.setErrorHandler((error, _req, reply) => {
  reply.code(error.statusCode || 500).send({error: error.message});
 });
 return app;
}

test.after(() => {
 resetWebDebounceForTests();
 resetWebPresenceForTests();
 running.clear();
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

test('1. RBAC guard: owner/admin/member/guest roles and space_members scoping', () => {
 db.prepare("INSERT OR REPLACE INTO users(id, username, display_name, role, status, created, updated) VALUES('u-mem', 'mem1', 'Member 1', 'member', 'active', ?, ?)").run(now(), now());
 db.prepare("INSERT OR REPLACE INTO users(id, username, display_name, role, status, created, updated) VALUES('u-gst', 'gst1', 'Guest 1', 'guest', 'active', ?, ?)").run(now(), now());
 db.prepare("INSERT OR REPLACE INTO space_members(space_id, user_id, role, created) VALUES('team-a', 'u-mem', 'member', ?)").run(now());
 db.prepare("INSERT OR REPLACE INTO space_members(space_id, user_id, role, created) VALUES('team-b', 'u-mem', 'viewer', ?)").run(now());
 db.prepare("INSERT OR REPLACE INTO space_members(space_id, user_id, role, created) VALUES('team-a', 'u-gst', 'guest', ?)").run(now());

 assert.ok(spacesForUser('owner', 'owner').includes('team-a'));
 assert.ok(spacesForUser('owner', 'owner').includes('team-b'));
 assert.deepEqual(spacesForUser('u-mem', 'member'), ['team-a', 'team-b']);
 assert.deepEqual(spacesForUser('u-gst', 'guest'), ['team-a']);

 const reqOwner = {};
 setActor(reqOwner, {userId: 'owner', displayName: 'Owner', role: 'owner', spaces: spacesForUser('owner', 'owner'), isOwner: true});
 assert.equal(getActor(reqOwner)?.isOwner, true);
 assert.doesNotThrow(() => requireRole(reqOwner, ['owner', 'admin']));
 assert.doesNotThrow(() => requireSpaceAccess(reqOwner, 'private', 'write'));

 const reqMem = {};
 setActor(reqMem, {userId: 'u-mem', displayName: 'Member 1', role: 'member', spaces: spacesForUser('u-mem', 'member'), isOwner: false});
 assert.throws(() => requireRole(reqMem, ['owner', 'admin']), err => err.statusCode === 403);
 assert.doesNotThrow(() => requireSpaceAccess(reqMem, 'team-a', 'write'));
 assert.doesNotThrow(() => requireSpaceAccess(reqMem, 'team-b', 'read'));
 assert.throws(() => requireSpaceAccess(reqMem, 'team-b', 'write'), err => err.statusCode === 403);
 assert.throws(() => requireSpaceAccess(reqMem, 'private', 'read'), err => err.statusCode === 403);

 const reqGuest = {};
 setActor(reqGuest, {userId: 'u-gst', displayName: 'Guest 1', role: 'guest', spaces: spacesForUser('u-gst', 'guest'), isOwner: false});
 assert.doesNotThrow(() => requireSpaceAccess(reqGuest, 'team-a', 'read'));
 assert.throws(() => requireSpaceAccess(reqGuest, 'team-a', 'write'), err => err.statusCode === 403);

 // Team mode isAdminId checks ADMINS in addition to ownerId.
 assert.equal(isAdminId('ou_owner', 'ou_owner'), true);
 assert.equal(isAdminId('ou_team_admin_1', 'ou_owner'), true);
 assert.equal(isAdminId('ou_stranger', 'ou_owner'), false);
});

test('2. Async scrypt & users CRUD routes enforce RBAC', async () => {
 const hashed = await digest('super-secret-password');
 assert.ok(hashed.includes(':'));
 assert.equal(await check('super-secret-password', hashed), true);
 assert.equal(await check('wrong-password', hashed), false);
 assert.equal(await check('x', 'sso-only'), false);

 const app = buildApp();
 await authRoutes(app);
 await usersRoutes(app);
 app.get('/api/test-cookie', async (req, reply) => {
  startSession(reply, req.query.user || 'owner');
  return {ok: true};
 });
 await app.ready();

 // Issue owner cookie (herald) and verify authenticated accepts both herald and herald cookies.
 const ownerSess = await app.inject({url: '/api/test-cookie?user=owner'});
 const setCookie = ownerSess.headers['set-cookie'];
 assert.ok(String(setCookie).startsWith('herald='));
 const ownerToken = String(setCookie).split(';')[0].split('=')[1];

 const statusHerald = await app.inject({url: '/api/auth/status', cookies: {herald: ownerToken}});
 assert.equal(statusHerald.statusCode, 200);
 const statusJson = statusHerald.json();
 assert.equal(statusJson.authenticated, true);
 assert.equal(statusJson.mode, 'team');
 assert.ok(Array.isArray(statusJson.providers));

 // Owner creates a new member with async scrypt password and space membership.
 const created = await app.inject({
  method: 'POST',
  url: '/api/users',
  cookies: {herald: ownerToken},
  payload: {username: 'alice', displayName: 'Alice', role: 'member', password: 'alice-password-123', spaces: ['team-a']},
 });
 assert.equal(created.statusCode, 201);
 const alice = created.json().user;
 assert.equal(alice.username, 'alice');
 assert.equal(alice.hasPassword, true);
 assert.equal('password_hash' in alice, false);
 assert.deepEqual(alice.spaces, [{spaceId: 'team-a', role: 'member'}]);

 // Duplicate username rejected with 409.
 const dup = await app.inject({
  method: 'POST',
  url: '/api/users',
  cookies: {herald: ownerToken},
  payload: {username: 'alice', password: 'another-password-123'},
 });
 assert.equal(dup.statusCode, 409);

 // Member session rejected with 403 on all /api/users routes.
 const memSess = await app.inject({url: `/api/test-cookie?user=${alice.id}`});
 const memToken = String(memSess.headers['set-cookie']).split(';')[0].split('=')[1];
 assert.equal((await app.inject({url: '/api/users', cookies: {herald: memToken}})).statusCode, 403);
 assert.equal((await app.inject({method: 'POST', url: '/api/users', cookies: {herald: memToken}, payload: {username: 'bob'}})).statusCode, 403);
 assert.equal((await app.inject({method: 'DELETE', url: `/api/users/${alice.id}`, cookies: {herald: memToken}})).statusCode, 403);

 // Update spaces & delete user.
 const upd = await app.inject({
  method: 'PUT',
  url: `/api/users/${alice.id}/spaces`,
  cookies: {herald: ownerToken},
  payload: {spaces: [{spaceId: 'team-a', role: 'member'}, {spaceId: 'team-b', role: 'viewer'}]},
 });
 assert.equal(upd.statusCode, 200);
 assert.equal(upd.json().user.spaces.length, 2);

 const del = await app.inject({method: 'DELETE', url: `/api/users/${alice.id}`, cookies: {herald: ownerToken}});
 assert.equal(del.statusCode, 200);
 await app.close();
});

test('3. Web Chat thread creation, queued merge, safe interrupt guard, presence, and hideFromMainChat filtering', async () => {
 const app = buildApp();
 chatRoutes(app);
 app.get('/api/test-owner', async (_req, reply) => {
  startSession(reply, 'owner');
  return {ok: true};
 });
 await app.ready();
 const sess = await app.inject({url: '/api/test-owner'});
 const token = String(sess.headers['set-cookie']).split(';')[0].split('=')[1];

 // Create thread.
 const created = await app.inject({
  method: 'POST',
  url: '/api/chat/threads',
  cookies: {herald: token},
  payload: {spaceId: 'private', title: 'Test Thread'},
 });
 assert.equal(created.statusCode, 200);
 const tid = created.json().id;
 assert.ok(tid.startsWith('side-'));

 // First message queues a task with debounce armed; second message merges into it.
 const m1 = await app.inject({
  method: 'POST',
  url: `/api/chat/threads/${tid}/messages`,
  cookies: {herald: token},
  payload: {text: '第一句'},
 });
 assert.equal(m1.statusCode, 200);
 const taskId = m1.json().taskId;
 assert.ok(m1.json().debounceMs > 0);

 const m2 = await app.inject({
  method: 'POST',
  url: `/api/chat/threads/${tid}/messages`,
  cookies: {herald: token},
  payload: {text: '补充第二句'},
 });
 assert.equal(m2.statusCode, 200);
 assert.equal(m2.json().taskId, taskId);
 assert.equal(m2.json().coalesced, 'debounce');

 const taskRow = db.prepare('SELECT prompt FROM tasks WHERE id=?').get(taskId);
 assert.ok(taskRow.prompt.includes('第一句'));
 assert.ok(taskRow.prompt.includes('补充第二句'));

 // Also verify Layer 2 queued merge (when task is queued without an active debounce timer).
 resetWebDebounceForTests();
 const m3 = await app.inject({
  method: 'POST',
  url: `/api/chat/threads/${tid}/messages`,
  cookies: {herald: token},
  payload: {text: '排队追加第三句'},
 });
 assert.equal(m3.statusCode, 200);
 assert.equal(m3.json().taskId, taskId);
 assert.equal(m3.json().coalesced, 'queued');
 const taskRow2 = db.prepare('SELECT prompt FROM tasks WHERE id=?').get(taskId);
 assert.ok(taskRow2.prompt.includes('排队追加第三句'));

 // Mark task complete so subsequent scheduler tests start clean.
 db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(taskId);

 // Insert a hidden background task for main chat and confirm hideFromMainChat filters it out.
 const hiddenId = 'hidden-main-task-1';
 db.prepare("INSERT INTO tasks(id, space_id, title, prompt, status, mode, origin, created, updated, approved) VALUES(?, 'private', 'BG', 'bg', 'complete', 'work', ?, ?, ?, ?)")
  .run(hiddenId, JSON.stringify({platform: 'dashboard', isOwner: true, isPrivate: true, webThread: 'main', hideFromMainChat: true}), now(), now(), now());
 const mainMsgs = await app.inject({url: '/api/chat/threads/main/messages', cookies: {herald: token}});
 assert.equal(mainMsgs.statusCode, 200);
 assert.equal(mainMsgs.json().messages.some(m => m.id === hiddenId), false);

 // Safe interrupt checks: clean window passes, outbox or mutating tool blocks.
 const nowMs = Date.now();
 const baseTask = {prompt: 'hi', created: new Date(nowMs - 5000).toISOString(), run_started: new Date(nowMs - 5000).toISOString(), platform: 'dashboard', supersedeCount: 0};
 assert.equal(evaluateSafeInterrupt(baseTask, 10, {operationsCount: 0, outboxCount: 0, questionsCount: 0, checkpoints: []}, nowMs).safe, true);
 assert.equal(evaluateSafeInterrupt(baseTask, 10, {operationsCount: 0, outboxCount: 1, questionsCount: 0, checkpoints: []}, nowMs).reason, 'has_outbox');
 assert.equal(evaluateSafeInterrupt(baseTask, 10, {operationsCount: 0, outboxCount: 0, questionsCount: 0, checkpoints: [{kind: 'tool/call', text: JSON.stringify({name: 'write_file', input: {path: 'a'}})}]}, nowMs).reason, 'has_mutating_checkpoint');

 // Dynamic ExtensionTool.mutating check without hardcoded tool names.
 extTools.set('custom_ext_op', {
  ext: {name: 'demo'},
  tool: {
   description: 'demo',
   inputSchema: {},
   mutating: (args) => args?.mode === 'write',
   run: async () => ({}),
  },
 });
 try {
  assert.equal(evaluateSafeInterrupt(baseTask, 10, {operationsCount: 0, outboxCount: 0, questionsCount: 0, checkpoints: [{kind: 'tool/call', text: JSON.stringify({name: 'custom_ext_op', input: {mode: 'read'}})}]}, nowMs).safe, true);
  assert.equal(evaluateSafeInterrupt(baseTask, 10, {operationsCount: 0, outboxCount: 0, questionsCount: 0, checkpoints: [{kind: 'tool/call', text: JSON.stringify({name: 'custom_ext_op', input: {mode: 'write'}})}]}, nowMs).reason, 'has_mutating_checkpoint');
 } finally {
  extTools.delete('custom_ext_op');
 }

 // Presence tracking.
 resetWebPresenceForTests();
 assert.equal(isOwnerActiveWeb(), false);
 recordWebPresence({clientId: 'c1', active: true, view: 'chat', threadId: 'main'});
 assert.equal(isOwnerActiveWeb(), false); // no SSE yet
 sseClientConnected();
 assert.equal(isOwnerActiveWeb(), true);
 sseClientDisconnected();
 assert.equal(isOwnerActiveWeb(), false);
 await app.close();
});

test('4. Parallel fork for webThread in dispatch.ts and ~p<hex> stripping in continuity.ts', () => {
 running.clear();
 const baseKey = 'web-side-forkbase';
 // Mark baseKey busy.
 running.set('busy-task', {sessionKey: baseKey, background: false});

 const ts = now();
 db.prepare("INSERT INTO tasks(id, space_id, title, prompt, status, mode, origin, session_key, created, updated, approved, attempts) VALUES('fork-web-1', 'private', 'T1', 'first', 'complete', 'work', ?, ?, ?, ?, ?, 0)")
  .run(JSON.stringify({platform: 'dashboard', isOwner: true, isPrivate: true, webThread: 'side-forkbase'}), baseKey, '2026-01-01T00:00:00.000Z', ts, ts);
 db.prepare("INSERT INTO tasks(id, space_id, title, prompt, status, mode, origin, session_key, created, updated, approved, attempts) VALUES('fork-web-2', 'private', 'T2', 'second', 'queued', 'work', ?, ?, ?, ?, ?, 0)")
  .run(JSON.stringify({platform: 'dashboard', isOwner: true, isPrivate: true, webThread: 'side-forkbase'}), baseKey, ts, ts, ts);

 const picked = pickNext(new Set());
 assert.ok(picked);
 assert.equal(picked.id, 'fork-web-2');
 assert.match(picked.session_key, /^web-side-forkbase~p[a-f0-9]{6}$/);

 const cont = continuity(picked, picked.session_key);
 assert.ok(cont.conversation.some(c => c.title === 'T1'));
 running.clear();
});

test('5. resolveReplyTarget reverses known omt_... IDs and rejects unknown omt_... IDs', () => {
 const ts = now();
 db.prepare("INSERT INTO chat_messages(id, space_id, app_id, chat_id, message_id, sender_id, sender_name, sender_type, text, mentions, reply_to, thread_id, created, source) VALUES('cm-1', 'team-a', 'app_1', 'oc_chat1', 'om_root1', 'ou_u1', 'User', 'user', 'root msg', '[]', NULL, 'omt_known1', ?, 'event')")
  .run(ts);

 const known = resolveReplyTarget('app_1', 'oc_chat1', 'omt_known1');
 assert.equal(known.error, undefined);
 assert.equal(known.messageId, 'om_root1');
 assert.equal(known.threadId, 'omt_known1');

 const unknown = resolveReplyTarget('app_1', 'oc_chat1', 'omt_missing999');
 assert.equal(unknown.messageId, null);
 assert.ok(unknown.error && unknown.error.includes('omt_missing999'));

 const normal = resolveReplyTarget('app_1', 'oc_chat1', 'om_root1');
 assert.equal(normal.error, undefined);
 assert.equal(normal.messageId, 'om_root1');
 assert.equal(normal.threadId, 'omt_known1');
});
