import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import * as lark from '@larksuiteoapi/node-sdk';

const dir = mkdtempSync(join(tmpdir(), 'herald-resolve-chat-'));
writeFileSync(join(dir, 'master.key'), Buffer.alloc(32, 7));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'master.key');
process.env.HERALD_PROFILE = JSON.stringify({
 extensions: [],
 companyMarkers: {beta: ['BetaSecretCode']},
});
process.env.NODE_ENV = 'test';

const {default: Fastify} = await import('fastify');
const {db, hash, now, saveCredential, setSetting} = await import('../core/store.ts');
const {addChannel} = await import('../core/channel.ts');
const {registerChat} = await import('../core/conversation/collab.ts');
const {receive} = await import('../core/conversation/inbound.ts');
const {messagesRoutes} = await import('../core/broker/routes/messages.ts');
const {default: feishu} = await import('../channels/feishu/channel.ts');

test.after(() => {
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

function seedSpace(id, platform = 'mockchat', kind = 'company') {
 db.prepare('INSERT OR IGNORE INTO spaces(id,name,kind,platform,created) VALUES(?,?,?,?,?)')
  .run(id, id, kind, platform, now());
 if (kind === 'company') {
  db.prepare('UPDATE spaces SET platform=? WHERE id=?').run(platform, id);
 }
}

function seedWorker(spaceId, originObj, opts = {}) {
 const taskId = 'task-' + Math.random().toString(36).slice(2, 10);
 const token = 'tok-' + taskId;
 db.prepare('INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved,taint) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  .run(
   taskId,
   spaceId,
   't',
   opts.prompt || 'send to group',
   opts.status || 'running',
   opts.mode || 'work',
   JSON.stringify(originObj),
   now(),
   now(),
   opts.approved === undefined ? now() : opts.approved,
   JSON.stringify(opts.taint || []),
  );
 db.prepare('INSERT INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)')
  .run(hash(token), taskId, spaceId, Date.now() + 3600_000);
 return {taskId, token};
}

test('otherChatTarget resolves uncached groups with connector filtering, singleflight, negative cache semantics and boundaries', async () => {
 seedSpace('private', null, 'private');
 seedSpace('alpha', 'mockchat');
 seedSpace('beta', 'mockchat');
 seedSpace('gamma', 'otherplat');
 seedSpace('delta', 'mockchat2');
 saveCredential('alpha', 'mockchat', {appId: 'app-alpha', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_dm'});
 saveCredential('beta', 'mockchat', {appId: 'app-beta', appSecret: 'sec', enabled: true, ownerId: 'u_owner'});
 // Gamma has credentials for mockchat but its space platform is otherplat, so sp.connectors excludes mockchat.
 saveCredential('gamma', 'mockchat', {appId: 'app-gamma', appSecret: 'sec', enabled: true, ownerId: 'u_owner'});
 setSetting('supervisor', {spaceId: 'alpha', kind: 'mockchat', appId: 'app-alpha'});

 const resolved = [];
 let transientAttempts = 0;
 let singleflightCalls = 0;
 const singleflightGate = Promise.withResolvers();

 addChannel({
  id: 'mockchat',
  label: 'MockChat',
  appName: 'MockChat',
  scenes: {primary: true},
  config: {secrets: ['appSecret'], save: 'bot'},
  card: () => ({configured: true}),
  start: () => {},
  deliver: async () => 'm1',
  resolveChat: async (cfg, _space, chatId) => {
   resolved.push(`${cfg.appId}:${chatId}`);
   if (chatId === 'oc_brand_new' && cfg.appId === 'app-alpha') return {member: true, name: 'New Group'};
   if (chatId === 'oc_both') return {member: true, name: 'Shared Group'};
   if (chatId === 'oc_singleflight' && cfg.appId === 'app-alpha') {
    singleflightCalls++;
    await singleflightGate.promise;
    return {member: true, name: 'Dedup Group'};
   }
   if (chatId === 'oc_transient' && cfg.appId === 'app-alpha') {
    transientAttempts++;
    if (transientAttempts === 1) throw new Error('temporary 503');
    return {member: true, name: 'Recovered Group'};
   }
   return {member: false};
  },
 });

 const app = Fastify();
 messagesRoutes(app);

 // 1. Newly joined group is verified via resolveChat, registered as member=1, and excludes gamma (connector mismatch).
 const w1 = seedWorker('private', {platform: 'mockchat', configSpace: 'alpha', appId: 'app-alpha', chatId: 'oc_dm', isPrivate: true, isOwner: true, senderId: 'u_owner'});
 const r1 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_brand_new', text: 'Hello newly joined group!'},
 });
 assert.equal(r1.statusCode, 200, r1.body);
 const row = db.prepare('SELECT member, name FROM chats WHERE app_id=? AND chat_id=?').get('app-alpha', 'oc_brand_new');
 assert.equal(row.member, 1);
 assert.equal(row.name, 'New Group');
 assert.ok(!resolved.some(x => x.startsWith('app-gamma:')), 'space without connector must not be probed');

 // 2. A chat marked as p2p is never probed or overwritten into a group.
 registerChat('app-alpha', 'alpha', 'oc_private_dm', {kind: 'p2p', member: 0});
 const r2 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_private_dm', text: 'Should not cross into p2p'},
 });
 assert.equal(r2.statusCode, 404);
 assert.equal(db.prepare('SELECT kind FROM chats WHERE app_id=? AND chat_id=?').get('app-alpha', 'oc_private_dm').kind, 'p2p');

 // 3. Web task in beta cannot resolve alpha's group.
 const wBeta = seedWorker('beta', {platform: 'web', isOwner: true, senderId: 'u_owner'});
 const r3 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wBeta.token}`},
  payload: {chatId: 'oc_brand_new', text: 'Cross-space web attempt'},
 });
 assert.equal(r3.statusCode, 403);

 // 4. Two connections both confirming membership still return 409.
 const r4 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_both', text: 'Ambiguous target'},
 });
 assert.equal(r4.statusCode, 409);

 // 5. Path-injection and dot-dot chatIds are never probed via resolveChat.
 const beforeBad = resolved.length;
 for (const badChatId of ['../other/chat?x=1', 'oc_foo..bar']) {
  const rBad = await app.inject({
   method: 'POST',
   url: '/send',
   headers: {authorization: `Bearer ${w1.token}`},
   payload: {chatId: badChatId, text: 'Path traversal attempt'},
  });
  assert.equal(rBad.statusCode, 404);
 }
 assert.equal(resolved.length, beforeBad);

 // 6. Definite {member: false} is negatively cached; inconclusive null/exception is NOT negatively cached.
 const beforeNeg = resolved.length;
 const rNeg1 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_not_member', text: 'First miss should probe'},
 });
 assert.equal(rNeg1.statusCode, 404);
 const afterNeg1 = resolved.length;
 assert.ok(afterNeg1 > beforeNeg);
 const rNeg2 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_not_member', text: 'Second miss should hit negative cache'},
 });
 assert.equal(rNeg2.statusCode, 404);
 assert.equal(resolved.length, afterNeg1);

 const rTrans1 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_transient', text: 'Transient failure first attempt'},
 });
 assert.equal(rTrans1.statusCode, 404);
 assert.equal(transientAttempts, 1);
 const rTrans2 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_transient', text: 'Recovered on immediate retry'},
 });
 assert.equal(rTrans2.statusCode, 200, rTrans2.body);
 assert.equal(transientAttempts, 2);

 // 7. Concurrent probes for the same uncached chat coalesce via singleflight.
 const wSf1 = seedWorker('private', {platform: 'mockchat', configSpace: 'alpha', appId: 'app-alpha', chatId: 'oc_dm', isPrivate: true, isOwner: true, senderId: 'u_owner'});
 const wSf2 = seedWorker('private', {platform: 'mockchat', configSpace: 'alpha', appId: 'app-alpha', chatId: 'oc_dm', isPrivate: true, isOwner: true, senderId: 'u_owner'});
 const p1 = app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wSf1.token}`},
  payload: {chatId: 'oc_singleflight', text: 'Alpha release checklist is ready for review.'},
 });
 const p2 = app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wSf2.token}`},
  payload: {chatId: 'oc_singleflight', text: 'Quarterly deployment metrics summary published.'},
 });
 await new Promise(r => setImmediate(r));
 singleflightGate.resolve();
 const [rs1, rs2] = await Promise.all([p1, p2]);
 assert.equal(rs1.statusCode, 200, rs1.body);
 assert.equal(rs2.statusCode, 200, rs2.body);
 assert.equal(singleflightCalls, 1);

 // 8. Credential revision TOCTOU during async resolveChat refuses to register or dispatch.
 addChannel({
  id: 'mockchat2',
  label: 'MockChat2',
  appName: 'MockChat2',
  scenes: {primary: true},
  config: {secrets: ['appSecret'], save: 'bot'},
  card: () => ({configured: true}),
  start: () => {},
  deliver: async () => 'm2',
  resolveChat: async () => {
   saveCredential('delta', 'mockchat2', {appId: 'app-delta-2', appSecret: 'rotated', enabled: false, ownerId: 'u_owner'});
   return {member: true, name: 'Stale Group'};
  },
 });
 saveCredential('delta', 'mockchat2', {appId: 'app-delta-2', appSecret: 'sec', enabled: true, ownerId: 'u_owner'});
 const r6 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_toctou_chat', text: 'Should reject on rotated cred'},
 });
 assert.equal(r6.statusCode, 404);
 assert.equal(db.prepare('SELECT 1 FROM chats WHERE app_id=? AND chat_id=?').get('app-delta-2', 'oc_toctou_chat'), undefined);

 await app.close();
});

test('sendMessage reloads worker state after async resolveChat to block TOCTOU taint and cancellation bypasses', async () => {
 seedSpace('private', null, 'private');
 seedSpace('toctou', 'toctouchat');
 saveCredential('toctou', 'toctouchat', {appId: 'app-toctou', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_toctou_dm'});
 setSetting('supervisor', {spaceId: 'toctou', kind: 'toctouchat', appId: 'app-toctou'});

 let onProbe = () => {};
 addChannel({
  id: 'toctouchat',
  label: 'ToctouChat',
  appName: 'ToctouChat',
  scenes: {primary: true},
  config: {secrets: ['appSecret'], save: 'bot'},
  card: () => ({configured: true}),
  start: () => {},
  deliver: async () => 'm-toctou',
  resolveChat: async (_cfg, _space, chatId) => {
   await new Promise(r => setImmediate(r));
   onProbe(chatId);
   return {member: true, name: 'Target Group'};
  },
 });

 const app = Fastify();
 messagesRoutes(app);

 // 1. Taint injected into tasks.taint while awaiting resolveChat must be caught by outboundProblems after worker(req) refresh.
 const wTaint = seedWorker('private', {platform: 'toctouchat', configSpace: 'toctou', appId: 'app-toctou', chatId: 'oc_toctou_dm', isPrivate: true, isOwner: true, senderId: 'u_owner'});
 onProbe = () => {
  db.prepare('UPDATE tasks SET taint=? WHERE id=?').run(JSON.stringify(['beta']), wTaint.taskId);
 };
 const resTaint = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wTaint.token}`},
  payload: {chatId: 'oc_taint_target', text: 'Sharing BetaSecretCode details with group'},
 });
 assert.equal(resTaint.statusCode, 400, resTaint.body);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE task_id=?').get(wTaint.taskId).n, 0);

 // 2. Task cancelled while awaiting resolveChat must fail with 403 and neither registerChat nor enqueue outbox.
 const wCancel = seedWorker('private', {platform: 'toctouchat', configSpace: 'toctou', appId: 'app-toctou', chatId: 'oc_toctou_dm', isPrivate: true, isOwner: true, senderId: 'u_owner'});
 onProbe = () => {
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(wCancel.taskId);
 };
 const resCancel = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wCancel.token}`},
  payload: {chatId: 'oc_cancel_target', text: 'Must not send after task cancellation'},
 });
 assert.equal(resCancel.statusCode, 403, resCancel.body);
 assert.equal(db.prepare('SELECT 1 FROM chats WHERE app_id=? AND chat_id=?').get('app-toctou', 'oc_cancel_target'), undefined);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE task_id=?').get(wCancel.taskId).n, 0);

 // 3. Approval revoked while awaiting resolveChat must fail message.otherChat re-check with 403.
 const wRevoke = seedWorker('toctou', {platform: 'toctouchat', configSpace: 'toctou', appId: 'app-toctou', chatId: 'oc_origin_grp', isPrivate: false, isOwner: false, senderId: 'u_member'});
 onProbe = () => {
  db.prepare('UPDATE tasks SET approved=NULL WHERE id=?').run(wRevoke.taskId);
 };
 const resRevoke = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wRevoke.token}`},
  payload: {chatId: 'oc_revoke_target', text: 'Must not send after approval revoked'},
 });
 assert.equal(resRevoke.statusCode, 403, resRevoke.body);
 assert.equal(db.prepare('SELECT 1 FROM chats WHERE app_id=? AND chat_id=?').get('app-toctou', 'oc_revoke_target'), undefined);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE task_id=?').get(wRevoke.taskId).n, 0);

 await app.close();
});

test('Feishu.resolveChat enforces fail-closed chat_mode, chat_status and inconclusive error semantics', async t => {
 const bot = {appId: 'cli_resolve_unit', appSecret: 'sec_resolve_unit', enabled: true, ownerId: 'ou_owner'};
 const responses = new Map();
 let httpCalls = 0;

 t.mock.method(lark.defaultHttpInstance, 'post', async () => ({
  code: 0,
  tenant_access_token: 'tok-unit',
  expire: 7200,
 }));
 t.mock.method(lark.defaultHttpInstance, 'request', async opts => {
  const url = String(opts?.url || '');
  httpCalls++;
  const mIn = url.match(/\/open-apis\/im\/v1\/chats\/([^/]+)\/members\/is_in_chat/);
  if (mIn) {
   const spec = responses.get(mIn[1]);
   if (!spec) return {code: 0, data: {is_in_chat: false}};
   if (spec.isInChatErr) throw spec.isInChatErr;
   return spec.isInChat;
  }
  const mGet = url.match(/\/open-apis\/im\/v1\/chats\/([^/]+)$/);
  if (mGet) {
   const spec = responses.get(mGet[1]);
   if (spec?.chatGetErr) throw spec.chatGetErr;
   return spec?.chatGet;
  }
  throw new Error('Unexpected URL: ' + url);
 });

 // Invalid chat_id format returns null without calling API.
 assert.equal(await feishu.resolveChat(bot, 'alpha', 'bad_chat_id'), null);
 assert.equal(httpCalls, 0);

 // is_in_chat: false -> {member: false}
 responses.set('oc_not_in', {isInChat: {code: 0, data: {is_in_chat: false}}});
 assert.deepEqual(await feishu.resolveChat(bot, 'alpha', 'oc_not_in'), {member: false});

 // p2p -> {member: false}
 responses.set('oc_p2p_chat', {
  isInChat: {code: 0, data: {is_in_chat: true}},
  chatGet: {code: 0, data: {chat_mode: 'p2p', chat_status: 'normal', name: 'DM'}},
 });
 assert.deepEqual(await feishu.resolveChat(bot, 'alpha', 'oc_p2p_chat'), {member: false});

 // group -> {member: true, name}
 responses.set('oc_grp_ok', {
  isInChat: {code: 0, data: {is_in_chat: true}},
  chatGet: {code: 0, data: {chat_mode: 'group', chat_status: 'normal', name: 'Engineering'}},
 });
 assert.deepEqual(await feishu.resolveChat(bot, 'alpha', 'oc_grp_ok'), {member: true, name: 'Engineering'});

 // topic -> {member: true, name}
 responses.set('oc_topic_ok', {
  isInChat: {code: 0, data: {is_in_chat: true}},
  chatGet: {code: 0, data: {chat_mode: 'topic', chat_status: 'normal', name: 'Topic Room'}},
 });
 assert.deepEqual(await feishu.resolveChat(bot, 'alpha', 'oc_topic_ok'), {member: true, name: 'Topic Room'});

 // Missing chat_mode -> null (fail-closed)
 responses.set('oc_missing_mode', {
  isInChat: {code: 0, data: {is_in_chat: true}},
  chatGet: {code: 0, data: {chat_status: 'normal', name: 'No Mode'}},
 });
 assert.equal(await feishu.resolveChat(bot, 'alpha', 'oc_missing_mode'), null);

 // Unknown chat_mode -> null (fail-closed)
 responses.set('oc_unknown_mode', {
  isInChat: {code: 0, data: {is_in_chat: true}},
  chatGet: {code: 0, data: {chat_mode: 'broadcast', chat_status: 'normal', name: 'Unknown'}},
 });
 assert.equal(await feishu.resolveChat(bot, 'alpha', 'oc_unknown_mode'), null);

 // Dissolved chat_status -> {member: false}
 responses.set('oc_dissolved', {
  isInChat: {code: 0, data: {is_in_chat: true}},
  chatGet: {code: 0, data: {chat_mode: 'group', chat_status: 'dissolved', name: 'Old Group'}},
 });
 assert.deepEqual(await feishu.resolveChat(bot, 'alpha', 'oc_dissolved'), {member: false});

 // Network exception -> null
 responses.set('oc_err', {
  isInChatErr: new Error('network timeout'),
 });
 assert.equal(await feishu.resolveChat(bot, 'alpha', 'oc_err'), null);
});

test('Feishu inbound replay does not revive removed groups and lifecycle events protect ownership and renames', async t => {
 seedSpace('feishu-a', 'feishu');
 seedSpace('feishu-b', 'feishu');
 const bot = {appId: 'cli_lifecycle_bot', appSecret: 'sec_lifecycle_bot', enabled: true, ownerId: 'ou_owner'};
 saveCredential('feishu-a', 'feishu', bot);

 let dispatcher;
 const renameGate = Promise.withResolvers();
 t.mock.method(lark.defaultHttpInstance, 'post', async () => ({
  code: 0,
  tenant_access_token: 'tok-life',
  expire: 7200,
 }));
 t.mock.method(lark.defaultHttpInstance, 'request', async opts => {
  const url = String(opts?.url || '');
  if (url.includes('/open-apis/bot/v3/info')) {
   return {bot: {open_id: 'ou_bot_self', app_name: 'Bot'}};
  }
  if (url.includes('/members')) {
   return {code: 0, data: {items: [{member_id: 'ou_sender', name: 'Alice'}], has_more: false}};
  }
  if (url.includes('/open-apis/im/v1/chats/oc_race_group')) {
   await renameGate.promise;
   return {code: 0, data: {name: 'Stale Backfill Name'}};
  }
  return {code: 0, data: {}};
 });
 t.mock.method(lark.WSClient.prototype, 'start', async opts => {
  dispatcher = opts.eventDispatcher;
 });
 t.mock.method(lark.WSClient.prototype, 'close', () => {});

 const live = await feishu.start('feishu-a', bot, {
  status: () => {},
  receive: (m, x) => receive(feishu, 'feishu-a', bot, m, x),
  dispatchChannelEvent: async () => {},
  submitCardForm: async () => {},
 });
 t.after(() => live.stop());

 const sendGroupSystemMsg = (chatId, messageId) => dispatcher.invoke({
  schema: '2.0',
  header: {event_type: 'im.message.receive_v1', app_id: bot.appId},
  event: {
   sender: {sender_type: 'user', sender_id: {open_id: 'ou_sender'}},
   message: {
    chat_id: chatId,
    message_id: messageId,
    message_type: 'system',
    content: '{}',
    chat_type: 'group',
   },
  },
 }, {needCheck: false});

 // 1. Fresh group message marks member=1; bot.deleted_v1 sets member=0; replaying the old message_id keeps member=0.
 await sendGroupSystemMsg('oc_live_group', 'om_msg_1');
 assert.equal(db.prepare('SELECT member FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_live_group').member, 1);

 await dispatcher.invoke({
  schema: '2.0',
  header: {event_type: 'im.chat.member.bot.deleted_v1', app_id: bot.appId},
  event: {chat_id: 'oc_live_group'},
 }, {needCheck: false});
 assert.equal(db.prepare('SELECT member FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_live_group').member, 0);

 await sendGroupSystemMsg('oc_live_group', 'om_msg_1');
 assert.equal(db.prepare('SELECT member FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_live_group').member, 0);

 // A genuinely fresh message after re-join restores member=1.
 await sendGroupSystemMsg('oc_live_group', 'om_msg_2');
 assert.equal(db.prepare('SELECT member FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_live_group').member, 1);

 // 2. Ownership & p2p protection: bot.added_v1 / updated_v1 / deleted_v1 / disbanded_v1 cannot overwrite p2p or another space's row.
 registerChat(bot.appId, 'feishu-a', 'oc_p2p_guard', {kind: 'p2p', member: 0, name: 'Private DM'});
 registerChat(bot.appId, 'feishu-b', 'oc_other_space', {kind: 'group', member: 1, name: 'Space B Group'});

 for (const ev of [
  {type: 'im.chat.member.bot.added_v1', event: {chat_id: 'oc_p2p_guard', name: 'Hijacked'}},
  {type: 'im.chat.updated_v1', event: {chat_id: 'oc_p2p_guard', after_change: {name: 'Renamed DM'}}},
  {type: 'im.chat.member.bot.added_v1', event: {chat_id: 'oc_other_space', name: 'Hijacked B'}},
  {type: 'im.chat.updated_v1', event: {chat_id: 'oc_other_space', after_change: {name: 'Renamed B'}}},
  {type: 'im.chat.member.bot.deleted_v1', event: {chat_id: 'oc_other_space'}},
  {type: 'im.chat.disbanded_v1', event: {chat_id: 'oc_other_space'}},
 ]) {
  await dispatcher.invoke({
   schema: '2.0',
   header: {event_type: ev.type, app_id: bot.appId},
   event: ev.event,
  }, {needCheck: false});
 }

 const p2pRow = db.prepare('SELECT kind, space_id, member, name FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_p2p_guard');
 assert.deepEqual({...p2pRow}, {kind: 'p2p', space_id: 'feishu-a', member: 0, name: 'Private DM'});
 const otherRow = db.prepare('SELECT kind, space_id, member, name FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_other_space');
 assert.deepEqual({...otherRow}, {kind: 'group', space_id: 'feishu-b', member: 1, name: 'Space B Group'});

 // 3. Rename race: bot.added_v1 async name backfill must not overwrite a newer name set by im.chat.updated_v1.
 await dispatcher.invoke({
  schema: '2.0',
  header: {event_type: 'im.chat.member.bot.added_v1', app_id: bot.appId},
  event: {chat_id: 'oc_race_group'},
 }, {needCheck: false});
 await dispatcher.invoke({
  schema: '2.0',
  header: {event_type: 'im.chat.updated_v1', app_id: bot.appId},
  event: {chat_id: 'oc_race_group', after_change: {name: 'Fresh Updated Name'}},
 }, {needCheck: false});
 renameGate.resolve();
 await new Promise(r => setTimeout(r, 20));
 const raceRow = db.prepare('SELECT name, member FROM chats WHERE app_id=? AND chat_id=?').get(bot.appId, 'oc_race_group');
 assert.deepEqual({...raceRow}, {name: 'Fresh Updated Name', member: 1});
});
