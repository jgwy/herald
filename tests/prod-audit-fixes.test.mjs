import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after} from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'herald-prod-audit-fixes-'));
process.env.HERALD_DATA = join(dir, 'data');
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Helper'},
 owner: {name: 'Owner'},
 defaultLocale: 'zh-CN',
 extensions: [],
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, now} = await import('../core/store.ts');
const {isOwnerSession} = await import('../core/tasks/start.ts');
const {disclosable, readSpace, taint} = await import('../core/access/disclosure.ts');
const {record} = await import('../core/conversation/chats.ts');
const {trivialKind} = await import('../core/conversation/owner-commands.ts');
const {plainPaths, outboundProblems, prepareOutbound} = await import('../core/conversation/outbound.ts');
const {withLocale} = await import('../core/i18n/server.ts');
const {botMeta, contentText, extractMentionNames, polledMessage} = await import('../channels/feishu/feishu.ts');

after(() => {
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('Bug 1: webhook tasks in private space are never ownerSession, never get private taint, and stay disclosable to hook', () => {
 const hookOrigin = {
  platform: 'hook',
  hook: 'relay',
  isPrivate: true,
  senderType: 'app',
  senderId: 'a_1',
  messageId: 'd_1',
 };

 assert.equal(isOwnerSession('private', hookOrigin), false);
 assert.equal(isOwnerSession('private', {platform: 'feishu', isPrivate: true, isOwner: false}), false);
 assert.equal(isOwnerSession('private', {platform: 'web', isPrivate: true, isOwner: true}), false);
 assert.equal(isOwnerSession('private', {platform: 'feishu', globalGroup: true, isPrivate: false, isOwner: true}), false);

 // Legitimate owner private sessions remain ownerSession = true.
 assert.equal(isOwnerSession('private', {platform: 'feishu', isPrivate: true, isOwner: true}), true);
 assert.equal(isOwnerSession('private', {platform: 'feishu', privateOnly: true}), true);
 assert.equal(isOwnerSession('private', {platform: 'feishu', ownerDM: true}), true);
 assert.equal(isOwnerSession('private', {platform: 'dashboard'}), true);
 assert.equal(isOwnerSession('private', {platform: 'dashboard', cli: true, cliUser: 'owner'}), true);
 assert.equal(isOwnerSession('acme', {platform: 'feishu', isPrivate: true, isOwner: true}), false);

 // Simulate webhook task creation: readSpace is 'shared', no private taint, disclosable to hook.
 const taskId = 'hook-task-1';
 const ts = now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,taint,created,updated)
  VALUES(?,'private','Relay delivery','Handle webhook','queued','qa',?,'[]',?,?)`)
  .run(taskId, JSON.stringify(hookOrigin), ts, ts);
 const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);

 assert.equal(readSpace(task), 'shared');
 assert.equal(isOwnerSession(task.space_id, JSON.parse(task.origin)), false);
 // Because ownerSession is false, start.ts does NOT call taint(task.id, ['private']).
 assert.deepEqual(JSON.parse(task.taint || '[]'), []);
 assert.equal(disclosable(task, {platform: 'hook'}), true);

 // Contrast: if private taint WERE mistakenly applied, hook disclosure would reject it.
 taint(taskId, ['private']);
 const tainted = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
 assert.equal(disclosable(tainted, {platform: 'hook'}), false);
});

test('Bug 2: record() resolves empty bot sender_name from agents cache and Feishu mention parsing populates agents', () => {
 const appId = 'cli_app_test';
 const chatId = 'oc_group_1';
 const botOpenId = 'ou_self_bot';
 const peerBotId = 'ou_peer_bot_1';
 const peerBotId2 = 'ou_peer_bot_2';
 const ownerId = 'ou_owner_1';

 // 1. Polled message with mentions extracts mentionNames and caches peer bot in agents.
 const polledMention = polledMessage({
  message_id: 'om_poll_1',
  msg_type: 'text',
  content: 'Please check with @BotAlpha on this.',
  sender: {id: ownerId, name: 'Owner', sender_type: 'user'},
  mentions: [{key: '@_user_1', id: peerBotId, name: 'BotAlpha'}],
 }, chatId, now(), null, false);

 assert.deepEqual(extractMentionNames([{id: {open_id: peerBotId}, name: 'BotAlpha'}]), {[peerBotId]: 'BotAlpha'});
 assert.deepEqual(polledMention.mentionNames, {[peerBotId]: 'BotAlpha'});

 record('acme', appId, polledMention, botOpenId, ownerId);
 const cached = db.prepare('SELECT name, kind FROM agents WHERE app_id=? AND open_id=?').get(appId, peerBotId);
 assert.equal(cached?.name, 'BotAlpha');

 // 2. Subsequent polled message from that peer bot with empty senderName resolves from agents cache.
 const polledFromBot = polledMessage({
  message_id: 'om_poll_2',
  msg_type: 'text',
  content: 'Status report ready.',
  sender: {id: peerBotId, name: '', sender_type: 'app'},
  mentions: [],
 }, chatId, now(), null, false);
 assert.equal(polledFromBot.senderName, '');

 const rec = record('acme', appId, polledFromBot, botOpenId, ownerId);
 assert.equal(rec.fresh, true);
 assert.equal(rec.row.sender_name, 'BotAlpha');
 const agentRow = db.prepare('SELECT name, kind, messages FROM agents WHERE app_id=? AND open_id=?').get(appId, peerBotId);
 assert.equal(agentRow?.name, 'BotAlpha');
 assert.equal(agentRow?.kind, 'agent');
 assert.equal(agentRow?.messages, 1);

 // 3. Inline <at user_id="...">Name</at> tag also teaches agents cache for another peer bot.
 record('acme', appId, {
  messageId: 'om_at_1',
  chatId,
  senderId: ownerId,
  senderName: 'Owner',
  senderType: 'user',
  text: '<at user_id="ou_peer_bot_2">BotBeta</at> check logs',
  mentions: [peerBotId2],
  created: now(),
  isPrivate: false,
  source: 'event',
 }, botOpenId, ownerId);
 const rec2 = record('acme', appId, {
  messageId: 'om_bot2_1',
  chatId,
  senderId: peerBotId2,
  senderName: '',
  senderType: 'app',
  text: 'Checking now.',
  mentions: [],
  created: now(),
  isPrivate: false,
  source: 'event',
 }, botOpenId, ownerId);
 assert.equal(rec2.row.sender_name, 'BotBeta');

 // 4. Feishu event contentText() learns mention names when a single botMeta app is active.
 botMeta.clear();
 botMeta.set(appId, {openId: botOpenId, name: 'Helper'});
 try {
  const peerBotId3 = 'ou_peer_bot_3';
  const rendered = contentText('text', JSON.stringify({text: '@_user_1 hello'}), [{key: '@_user_1', id: {open_id: peerBotId3}, name: 'BotGamma'}]);
  assert.equal(rendered, '@BotGamma hello');
  const cached3 = db.prepare('SELECT name FROM agents WHERE app_id=? AND open_id=?').get(appId, peerBotId3);
  assert.equal(cached3?.name, 'BotGamma');
 } finally {
  botMeta.clear();
 }
});

test('Bug 3: trivialKind(text, true) catches bot-prefixed acks/thanks while preserving real blockers and findings', () => {
 // Pure acks / thank-you / standing-by messages from peer bots MUST be classified as 'ack'.
 const pureAcks = [
  'BotA（PA-05）收到通知，已就位待命。',
  '@@Helper @@BotB @@BotC BotA（PA-05）收到三篇 r2 并发重跑通知（工单 0fbe40ab），已就位待命',
  '@@Helper @@BotB @@BotC 收到 BotB 独立复验一致；已就位',
  '@@BotB @@Helper 感谢放行前精准拦截（抄送 @@BotC @@BotD）',
  '@@Helper 感谢确认！',
  '@@Helper 感谢拦截复验',
  '@@Helper 感谢发车前拦雷',
  '@@Helper 已就位待命',
  '@@Helper 收到复核清单',
  'BotB 侧已同步收到，已登记。',
  '<at user_id="ou_1">Helper</at> Thanks, standing by.',
  '@Helper Acknowledged, queued on our side.',
 ];
 for (const msg of pureAcks) {
  assert.equal(trivialKind(msg, true), 'ack', `Expected pure bot ack to be swallowed: ${msg}`);
 }

 // Substantive bot messages (blockers, findings, questions, links, code blocks, hashes, long text) MUST NOT be swallowed.
 const substantive = [
  '@@Helper 紧急拦截：发现 3 个 P0 问题',
  '@@Helper 源码包已校验，SHA-256 一致，结论如下：通过',
  '@@Helper 请确认接口',
  '@@Helper 收到，但发现一个 P1 风险需要处理',
  '@@Helper 收到，跑测报错，根因在配置文件',
  '@@Helper 感谢提醒，这里触发 HOLD，补丁尚未合入',
  '@@Helper 收到，详见 https://example.com/pr/42',
  '@@Helper 收到，日志如下：\n```\nError: timeout\n```',
  '@@Helper 收到，补丁 diff 已附在附件里，请拍板',
  '@@Helper 收到，' + '补充说明内容'.repeat(70), // > 350 chars
 ];
 for (const msg of substantive) {
  assert.equal(trivialKind(msg, true), null, `Expected substantive bot message to NOT be swallowed: ${msg}`);
 }
});

test('Bug 4: plainPaths rewrites internal file:// links and bare file:// URLs so outboundProblems does not hold them', () => {
 const mdLink = '详见 [core_mod.py](file:///srv/herald/spaces/co-acme/workspace/proj-alpha/src/core_mod.py) 的实现';
 const rewritten = plainPaths(mdLink);
 assert.equal(rewritten, '详见 `core_mod.py` 的实现');

 const groupOrigin = {platform: 'feishu', configSpace: 'acme', chatId: 'oc_g1', isPrivate: false};
 assert.deepEqual(outboundProblems(groupOrigin, rewritten), []);

 // Also test with current HERALD_DATA root (host path without /workspace segment).
 const hostLink = `参考 [state.json](file://${process.env.HERALD_DATA}/control/state.json) 配置`;
 const rewrittenHost = plainPaths(hostLink);
 assert.equal(rewrittenHost, '参考 `state.json` 配置');
 assert.deepEqual(outboundProblems(groupOrigin, rewrittenHost), []);

 // Bare file:// internal URLs become readable labels in both zh-CN and en.
 const bareWs = '路径在 file:///srv/herald/spaces/co-acme/workspace/proj-alpha/src/core_mod.py 里';
 assert.equal(plainPaths(bareWs), '路径在 （工作区） 里');
 assert.equal(withLocale('en', () => plainPaths(bareWs)), '路径在 (workspace) 里');
 assert.deepEqual(outboundProblems(groupOrigin, plainPaths(bareWs)), []);

 const bareHost = `见 file://${process.env.HERALD_DATA}/control/state.json`;
 assert.equal(plainPaths(bareHost), '见 （系统内部）');
 assert.deepEqual(outboundProblems(groupOrigin, plainPaths(bareHost)), []);

 // prepareOutbound strips internal file:// links in group replies and passes outboundProblems cleanly.
 const prep = prepareOutbound(groupOrigin, mdLink);
 assert.equal(prep.body, '详见 `core_mod.py` 的实现');
 assert.deepEqual(outboundProblems(groupOrigin, prep.body), []);

 // Non-internal URLs remain intact.
 const publicMd = '参考 [README](https://example.com/org/workspace/README.md)';
 assert.equal(plainPaths(publicMd), publicMd);
});
