import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-collab-calls-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Herald'}, owner: {name: 'Owner'}, mode: 'team', defaultLocale: 'en'});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, now, setSetting} = await import('../core/store.ts');
const {actorForUserId} = await import('../core/auth/actor.ts');
const {defineExtension} = await import('../core/sdk.ts');
const {extensions} = await import('../core/extensions.ts');
const {languageHooks} = await import('../core/api/languages.ts');
const {collabRoutes} = await import('../core/api/collab.ts');
const {registerChat} = await import('../core/conversation/chats.ts');
const {collabState, dismissCollabCall, pendingCollabCount} = await import('../core/conversation/collab.ts');
const {receive} = await import('../core/conversation/inbound/routing.ts');
const {flushInbound} = await import('../core/conversation/inbound/admission.ts');
const {defaultLocale, withLocale} = await import('../core/i18n/server.ts');
const {systemMessage} = await import('../core/i18n/errors.ts');

const app = fastify();
languageHooks(app);
app.addHook('onRequest', async req => {
 const base = actorForUserId(String(req.headers['x-test-user'] || ''));
 const subset = req.headers['x-test-spaces'];
 req.actor = base && typeof subset === 'string'
  ? {...base, spaces: subset.split(',').map(s => s.trim()).filter(Boolean)}
  : base;
});
collabRoutes(app);

after(async () => {
 await flushInbound();
 await app.close();
 try { db.close(); } catch {}
 rmSync(root, {recursive: true, force: true});
});

test('owner slash commands exclude self from /status, handle quiet group /reject, backfills, and implicit budget drops', async () => {
 const ts = now();
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('workspace-a','Workspace A','company',?)").run(ts);
 registerChat('app1', 'private', 'oc_dm', {name: 'DM', kind: 'p2p', member: 1});
 registerChat('app1', 'workspace-a', 'oc_bf', {name: 'Group', kind: 'group', member: 1});
 const reactions = [];
 const channel = {
  id: 'feishu', label: 'Feishu', appName: 'Feishu',
  deliver: async () => ({}),
  react: async (_c, messageId, emoji) => { reactions.push({messageId, emoji}); },
  cards: [],
 };

 // /status in an empty inbox reports 0 unanswered mentions (never counts itself)
 await receive(channel, 'private', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_cmd_1', chatId: 'oc_dm', senderId: 'u_owner', senderName: 'Owner', senderType: 'user',
  text: '/status', mentions: [], replyTo: null, threadId: null, created: ts, isPrivate: true, source: 'event',
 }, {self: 'bot_1'});
 const cmdRow = db.prepare('SELECT addressed,task_id,handled FROM chat_messages WHERE message_id=?').get('m_cmd_1');
 assert.equal(cmdRow.addressed, 1);
 assert.equal(cmdRow.task_id, null);
 assert.equal(cmdRow.handled, 'replied');
 const statusOut = db.prepare("SELECT body FROM outbox WHERE kind='notice' ORDER BY rowid DESC LIMIT 1").get();
 assert.match(statusOut.body, /Unanswered requests in the last 24 hours: 0/);

 // Backfilled direct mention is marked ignored
 await receive(channel, 'workspace-a', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_bf_1', chatId: 'oc_bf', senderId: 'u_peer', senderName: 'Peer', senderType: 'user',
  text: '@Herald old mention', mentions: ['bot_1'], replyTo: null, threadId: null, created: ts, isPrivate: false, source: 'poll', backfill: true,
 }, {self: 'bot_1'});
 const bfRow = db.prepare('SELECT addressed,task_id,handled FROM chat_messages WHERE message_id=?').get('m_bf_1');
 assert.equal(bfRow.addressed, 1);
 assert.equal(bfRow.task_id, null);
 assert.equal(bfRow.handled, 'ignored');

 // Group owner /拒绝 triggers quiet refusal (reaction only, no group outbox notice, handled='reacted')
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
  VALUES('abcd1234-task','workspace-a','Pending task','do work','awaiting_approval','work',?,?,?)`)
  .run(JSON.stringify({platform: 'feishu', appId: 'app1', chatId: 'oc_bf', isPrivate: false}), ts, ts);
 const outboxBefore = db.prepare('SELECT COUNT(*) n FROM outbox').get().n;
 const reactionsBefore = reactions.length;
 await receive(channel, 'workspace-a', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_rej_1', chatId: 'oc_bf', senderId: 'u_owner', senderName: 'Owner', senderType: 'user',
  text: '/拒绝 abcd1234', mentions: ['bot_1'], replyTo: null, threadId: null, created: ts, isPrivate: false, source: 'event',
 }, {self: 'bot_1'});
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('abcd1234-task').status, 'cancelled');
 const rejRow = db.prepare('SELECT addressed,task_id,handled FROM chat_messages WHERE message_id=?').get('m_rej_1');
 assert.equal(rejRow.addressed, 1);
 assert.equal(rejRow.task_id, null);
 assert.equal(rejRow.handled, 'reacted');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n, outboxBefore);
 assert.equal(reactions.length, reactionsBefore + 1);

 // Implicit bot mention exceeding agentBudgetOk is marked handled='budget'
 setSetting('collab', {implicitReplies: true, botRepliesPerHour: 1});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
  VALUES('t_budget_used','workspace-a','Listen','msg','complete','qa',?,?,?)`)
  .run(JSON.stringify({platform: 'feishu', appId: 'app1', chatId: 'oc_bf', implicit: true}), ts, ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit,task_id)
  VALUES('m_prev_bot_imp','workspace-a','app1','oc_bf','m_prev_imp','u_bot2','OtherBot','app','Herald note','[]',?,'event',0,0,1,'t_budget_used')`).run(ts);
 await receive(channel, 'workspace-a', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_bot_imp_drop', chatId: 'oc_bf', senderId: 'u_bot2', senderName: 'OtherBot', senderType: 'app',
  text: 'Herald check this log please', mentions: [], replyTo: null, threadId: null, created: ts, isPrivate: false, source: 'event',
 }, {self: 'bot_1'});
 const budgetRow = db.prepare('SELECT addressed,implicit,task_id,handled FROM chat_messages WHERE message_id=?').get('m_bot_imp_drop');
 assert.equal(budgetRow.addressed, 0);
 assert.equal(budgetRow.implicit, 1);
 assert.equal(budgetRow.task_id, null);
 assert.equal(budgetRow.handled, 'budget');
});

test('burstCollect flush clears temporary dismiss mark when linking a created task', async () => {
 const ts = now();
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('workspace-a','Workspace A','company',?)").run(ts);
 registerChat('app1', 'workspace-a', 'oc_burst', {name: 'Burst Group', kind: 'group', member: 1});
 setSetting('collab', {implicitReplies: true, botRepliesPerHour: 10});
 const channel = {id: 'feishu', label: 'Feishu', appName: 'Feishu', deliver: async () => ({}), cards: []};

 await receive(channel, 'workspace-a', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_burst_race', chatId: 'oc_burst', senderId: 'u_bot_req', senderName: 'HelperBot', senderType: 'app',
  text: '/task inspect deployment failure', mentions: ['bot_1'], replyTo: null, threadId: null, created: ts, isPrivate: false, source: 'event',
 }, {self: 'bot_1'});

 const buffered = db.prepare('SELECT id,addressed,task_id,handled FROM chat_messages WHERE message_id=?').get('m_burst_race');
 assert.equal(buffered.addressed, 1);
 assert.equal(buffered.task_id, null);
 assert.equal(buffered.handled, null);

 // Dismiss while still buffered in burstCollect
 assert.deepEqual(dismissCollabCall(buffered.id, true), {spaceId: 'workspace-a'});
 assert.equal(db.prepare('SELECT handled FROM chat_messages WHERE id=?').get(buffered.id).handled, 'dismissed');

 // Flush burst buffer -> creates task and clears temporary dismissed flag
 await flushInbound();
 const linked = db.prepare('SELECT task_id,handled FROM chat_messages WHERE id=?').get(buffered.id);
 assert.ok(linked.task_id);
 assert.equal(linked.handled, null);
 const listed = collabState(true).calls.find(c => c.id === buffered.id);
 assert.equal(listed.task_id, linked.task_id);
 assert.equal(listed.handled, null);
});

test('collab endpoints enforce full-space RBAC, write permissions, private-space isolation, and localized audit events', async () => {
 assert.equal(defaultLocale, 'en');
 const ts = now();
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('workspace-a','Workspace A','company',?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('other','Other','company',?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('member1','Member','member',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('admin_part','PartialAdmin','admin',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('admin_ro','ReadOnlyAdmin','admin',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('admin_all','FullAdmin','admin',?,?)").run(ts, ts);

 registerChat('app1', 'workspace-a', 'oc_grp', {name: 'Group', kind: 'group', member: 1});
 registerChat('app1', 'private', 'oc_p2p', {name: 'DM', kind: 'p2p', member: 1});
 registerChat('app1', 'private', 'oc_priv_grp', {name: 'Private Group', kind: 'group', member: 1});
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_grp','workspace-a','app1','oc_grp','mg1','u1','Alice','user','@bot hi','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_p2p','private','app1','oc_p2p','mp1','u_owner','Owner','user','hi','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_priv_grp','private','app1','oc_priv_grp','mpg1','u1','Alice','user','@bot secret group','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_orphan','workspace-a','app1','oc_deleted_chat','mo1','u1','Alice','user','@bot orphan','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit,task_id)
  VALUES('c_claimed','workspace-a','app1','oc_grp','mg2','u1','Alice','user','@bot work','[]',?,'event',1,0,0,'t_123')`).run(ts);

 // pendingCollabCount and collabState hide both p2p and private-space group calls from non-owner admins
 assert.equal(pendingCollabCount(false), 1);
 assert.equal(pendingCollabCount(true), 4);
 const adminView = collabState(false);
 assert.ok(adminView.calls.some(c => c.id === 'c_grp'));
 assert.ok(!adminView.calls.some(c => c.id === 'c_p2p'));
 assert.ok(!adminView.calls.some(c => c.id === 'c_priv_grp'));
 assert.ok(!adminView.chats.some(c => c.chat_id === 'oc_priv_grp'));

 const req = (method, url, user, {lang = 'en', spaces, payload} = {}) => app.inject({
  method,
  url,
  headers: {
   'x-test-user': user,
   'accept-language': lang,
   ...(spaces ? {'x-test-spaces': spaces} : {}),
  },
  ...(payload !== undefined ? {payload} : {}),
 });
 const dismiss = (user, id, opts) => req('POST', `/api/collab/calls/${id}/dismiss`, user, opts);

 // Member -> 403 on all collab endpoints
 assert.equal((await req('GET', '/api/collab', 'member1')).statusCode, 403);
 assert.equal((await req('PUT', '/api/collab/settings', 'member1', {payload: {pollSeconds: 60}})).statusCode, 403);
 assert.equal((await req('POST', '/api/collab/poll', 'member1')).statusCode, 403);
 assert.equal((await dismiss('member1', 'c_grp')).statusCode, 403);

 // Read-only admin (extension denies space.write on one space, allows space.read on all)
 const roExt = defineExtension({
  name: 'test-readonly-admin',
  authorize: (actor, action, ctx) => !(actor.userId === 'admin_ro' && action === 'space.write' && ctx?.spaceId === 'other'),
 });
 extensions.push(roExt);
 try {
  const roGet = await req('GET', '/api/collab', 'admin_ro');
  assert.equal(roGet.statusCode, 200);
  assert.equal(roGet.json().canWrite, false);

  const roSettings = await req('PUT', '/api/collab/settings', 'admin_ro', {payload: {pollSeconds: 60}});
  assert.equal(roSettings.statusCode, 403);
  assert.equal(roSettings.json().code, 'COLLAB_ADMIN_REQUIRED');

  const roPoll = await req('POST', '/api/collab/poll', 'admin_ro');
  assert.equal(roPoll.statusCode, 403);
  assert.equal(roPoll.json().code, 'COLLAB_ADMIN_REQUIRED');

  const roDismissEn = await dismiss('admin_ro', 'c_grp', {lang: 'en'});
  assert.equal(roDismissEn.statusCode, 403);
  assert.equal(roDismissEn.json().code, 'COLLAB_ADMIN_REQUIRED');

  const roDismissZh = await dismiss('admin_ro', 'c_grp', {lang: 'zh-CN'});
  assert.equal(roDismissZh.statusCode, 403);
  assert.equal(roDismissZh.json().code, 'COLLAB_ADMIN_REQUIRED');
 } finally {
  extensions.pop();
 }

 // Restricted admin (extension denies space.read on one space) -> 403 COLLAB_ADMIN_REQUIRED
 const restrictExt = defineExtension({
  name: 'test-restrict-space',
  authorize: (actor, action, ctx) => !(actor.userId === 'admin_part' && action === 'space.read' && ctx?.spaceId === 'other'),
 });
 extensions.push(restrictExt);
 try {
  assert.equal((await req('GET', '/api/collab', 'admin_part')).statusCode, 403);
  const partEn = await dismiss('admin_part', 'c_grp', {lang: 'en'});
  assert.equal(partEn.statusCode, 403);
  assert.equal(partEn.json().code, 'COLLAB_ADMIN_REQUIRED');
  const partZh = await dismiss('admin_part', 'c_grp', {lang: 'zh-CN'});
  assert.equal(partZh.statusCode, 403);
  assert.equal(partZh.json().code, 'COLLAB_ADMIN_REQUIRED');
 } finally {
  extensions.pop();
 }

 // Admin whose actor.spaces is a strict subset of DB spaces -> 403 on all endpoints
 for (const [method, url, payload] of [
  ['GET', '/api/collab', undefined],
  ['PUT', '/api/collab/settings', {pollSeconds: 60}],
  ['POST', '/api/collab/poll', undefined],
  ['POST', '/api/collab/calls/c_grp/dismiss', undefined],
 ]) {
  const res = await req(method, url, 'admin_all', {spaces: 'workspace-a', payload});
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, 'COLLAB_ADMIN_REQUIRED');
 }

 // Full admin GET /api/collab exposes canWrite=true and hides private-space group calls
 const fullGet = await req('GET', '/api/collab', 'admin_all');
 assert.equal(fullGet.statusCode, 200);
 assert.equal(fullGet.json().canWrite, true);
 assert.ok(!fullGet.json().calls.some(c => c.id === 'c_priv_grp' || c.id === 'c_p2p'));

 // Full admin cannot dismiss p2p, private-space group, or orphaned-chat call -> 404 COLLAB_CALL_NOT_FOUND
 const p2pAdminEn = await dismiss('admin_all', 'c_p2p', {lang: 'en'});
 assert.equal(p2pAdminEn.statusCode, 404);
 assert.equal(p2pAdminEn.json().code, 'COLLAB_CALL_NOT_FOUND');
 assert.equal(p2pAdminEn.json().error, 'Pending mention was not found.');
 const p2pAdminZh = await dismiss('admin_all', 'c_p2p', {lang: 'zh-CN'});
 assert.equal(p2pAdminZh.statusCode, 404);
 assert.equal(p2pAdminZh.json().code, 'COLLAB_CALL_NOT_FOUND');
 const privGrpAdmin = await dismiss('admin_all', 'c_priv_grp', {lang: 'en'});
 assert.equal(privGrpAdmin.statusCode, 404);
 assert.equal(privGrpAdmin.json().code, 'COLLAB_CALL_NOT_FOUND');
 assert.equal((await dismiss('admin_all', 'c_orphan', {lang: 'en'})).statusCode, 404);

 // Claimed call -> 404
 assert.equal((await dismiss('owner', 'c_claimed', {lang: 'en'})).statusCode, 404);

 // Full admin dismisses group call -> 200, repeat -> 404, audit event localized with actor & space_id
 assert.equal((await dismiss('admin_all', 'c_grp', {lang: 'en'})).statusCode, 200);
 assert.equal((await dismiss('admin_all', 'c_grp', {lang: 'en'})).statusCode, 404);
 assert.equal(pendingCollabCount(false), 0);

 const grpEvent = db.prepare("SELECT space_id,kind,message FROM events WHERE kind='collab' ORDER BY id DESC LIMIT 1").get();
 assert.equal(grpEvent.space_id, 'workspace-a');
 const renderedEn = systemMessage(grpEvent.message);
 assert.match(renderedEn, /admin_all/);
 assert.match(renderedEn, /c_grp/);
 assert.doesNotMatch(renderedEn, /\p{Script=Han}/u);
 const renderedZh = withLocale('zh-CN', () => systemMessage(grpEvent.message));
 assert.match(renderedZh, /admin_all/);
 assert.match(renderedZh, /c_grp/);
 assert.match(renderedZh, /标记为已处理/);

 // Owner dismisses both p2p and private-space group calls -> 200
 assert.equal((await dismiss('owner', 'c_p2p', {lang: 'en'})).statusCode, 200);
 assert.equal((await dismiss('owner', 'c_priv_grp', {lang: 'en'})).statusCode, 200);
 const privEvent = db.prepare("SELECT space_id,kind,message FROM events WHERE kind='collab' ORDER BY id DESC LIMIT 1").get();
 assert.equal(privEvent.space_id, 'private');
 const privEn = systemMessage(privEvent.message);
 assert.match(privEn, /owner/);
 assert.match(privEn, /c_priv_g/);
 assert.doesNotMatch(privEn, /\p{Script=Han}/u);
 assert.equal(dismissCollabCall('c_p2p', true), null);

 const state = collabState(true);
 assert.equal(state.calls.find(c => c.id === 'c_grp').handled, 'dismissed');
 assert.equal(state.calls.find(c => c.id === 'c_p2p').handled, 'dismissed');
 assert.equal(state.calls.find(c => c.id === 'c_priv_grp').handled, 'dismissed');
});
