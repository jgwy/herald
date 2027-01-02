import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('Feishu OAuth helpers, woke/implicitThread, trivialKind bypass, ownerPrivateSeat, usage-model, toolManifest', async t => {
 const tmp = mkdtempSync(join(tmpdir(), 'herald-channel-integration-'));
 t.after(() => rmSync(tmp, {recursive: true, force: true}));
 process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN',publicUrl: 'https://test.invalid', agent: {name: 'Agent'}, owner: {name: 'Owner'}});
 process.env.HERALD_DATA = join(tmp, 'data');
 process.env.HERALD_KEY = join(tmp, 'key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));

 const {db, now} = await import('../core/store.ts');
 t.after(() => db.close());
 db.exec('PRAGMA foreign_keys=OFF');

 // 1. Feishu OAuth helpers
 const {deepString, deepArray, extractLarkUserIdentity} = await import('../channels/feishu/routes.ts');
 const scopesResp = {ok: true, data: {userScopes: ['im:message:send', 'docs:doc']}};
 assert.deepEqual(deepArray(scopesResp, 'userScopes'), ['im:message:send', 'docs:doc']);
 assert.equal(deepString(scopesResp, 'userScopes'), undefined);
 const botOnlyStatus = {ok: true, verified: true, identities: {bot: {openId: 'ou_bot_only'}}};
 assert.equal(extractLarkUserIdentity(botOnlyStatus).openId, undefined);
 assert.equal(extractLarkUserIdentity(botOnlyStatus).verified, false);
 const userStatus = {ok: true, data: {verified: true, identities: {bot: {openId: 'ou_bot'}, user: {openId: 'ou_owner', userName: 'Owner'}}}};
 assert.deepEqual(extractLarkUserIdentity(userStatus), {openId: 'ou_owner', userName: 'Owner', verified: true});

 // 2. woke() false-positive guard
 const {woke} = await import('../core/conversation/conversation.ts');
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES('t-requeue','claude-code','result','',?)").run(now());
 assert.equal(woke({id: 't-requeue', prompt: '【已批准·由你执行】帮我查一下'}), false);
 assert.equal(woke({id: 't-requeue', prompt: '帮我盯进度\n\n【唤醒】到点后：继续检查'}), true);

 // 3. implicitThread vs explicitAddressed
 const {record} = await import('../core/conversation/chats.ts');
 const t0 = now();
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,reply_to,thread_id,created,source,addressed,for_owner,implicit)
  VALUES('bot1','c1','app1','oc_grp','om_bot1','ou_bot','Bot','app','hi','[]',NULL,'omt_1',?,'event',0,0,0)`).run(t0);
 const recImp = record('c1', 'app1', {
  messageId: 'om_u1', chatId: 'oc_grp', senderId: 'ou_m1', senderName: 'Member', senderType: 'user',
  text: '挺好的，咱们明天继续', mentions: [], threadId: 'omt_1', created: now(), isPrivate: false, source: 'event',
 }, 'ou_bot', 'ou_owner');
 assert.equal(recImp.row.addressed, 1);
 assert.equal(recImp.implicitThread, true);
 const recExp = record('c1', 'app1', {
  messageId: 'om_u2', chatId: 'oc_grp', senderId: 'ou_m1', senderName: 'Member', senderType: 'user',
  text: '@Bot 帮我总结', mentions: ['ou_bot'], threadId: 'omt_1', created: now(), isPrivate: false, source: 'event',
 }, 'ou_bot', 'ou_owner');
 assert.equal(recExp.implicitThread, false);

 // 4. shouldBypassTrivialAck
 const {shouldBypassTrivialAck} = await import('../core/conversation/inbound.ts');
 const baseMsg = {
  messageId: 'om_x', chatId: 'oc_dm', senderId: 'ou_u', senderName: 'U', senderType: 'user',
  text: '好的', mentions: [], created: now(), isPrivate: true, source: 'event',
 };
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, {...baseMsg, messageId: 'cardtap-123'}, '好的', 'ack', null, 'ou_bot'), true);
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, baseMsg, '好的', 'ack', {id: 'o1', ref: null}, 'ou_bot'), true);
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, baseMsg, '谢谢', 'social', {id: 'o1', ref: null}, 'ou_bot'), false);
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, baseMsg, '你好', 'social', null, 'ou_bot'), true);
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, {...baseMsg, isPrivate: false}, '你好', 'social', null, 'ou_bot'), false);
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,status,created) VALUES('obq','t1',?,'要我现在合并吗？','sent',?)")
  .run(JSON.stringify({appId: 'app1', chatId: 'oc_dm', threadId: null}), now());
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, baseMsg, '可以', 'ack', null, 'ou_bot'), true);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit,handled)
  VALUES('r1','c1','app1','oc_grp','om_prev','ou_u','U','user','ok','[]',?,'event',1,0,0,'reacted')`).run(now());
 assert.equal(shouldBypassTrivialAck({appId: 'app1'}, {...baseMsg, chatId: 'oc_grp', isPrivate: false, messageId: 'om_next'}, 'ok', 'ack', null, 'ou_bot'), true);

 // 5. Owner actions in group chats + true leak-prevention boundaries
 const {ownerPrivateSeat} = await import('../core/access/who.ts');
 const {can, valueOnly} = await import('../core/access/policy.ts');
 const {ownerDesk} = await import('../core/broker/desk.ts');
 const {canPushProtectedBranch} = await import('../core/tools/gitremote.ts');
 const grpTask = {id: 'tg', space_id: 'c1', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: true, isPrivate: false, chatId: 'oc_g', platform:'sample',configSpace:'c1',senderId:'lead',appId:'app1'})};
 const dmTask = {id: 'td', space_id: 'private', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: true, isPrivate: true, chatId: 'oc_p'})};
 const memTask = {id: 'tm0', space_id: 'main-co', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: false, isPrivate: false, chatId: 'oc_g', senderId: 'ou_mem', senderType: 'user'})};
 assert.equal(ownerPrivateSeat(grpTask), false);
 assert.equal(ownerPrivateSeat(dmTask), true);
 // Owner may trigger management actions in groups
 const gList = await ownerDesk({task: grpTask}, {action: 'grant', op: 'list'});
 assert.ok(gList);
 const sDef = await ownerDesk({task: grpTask}, {action: 'secret', op: 'define', name: 'grp-test', title: 'T', fields: [{key: 'apiKey', label: 'Key'}]});
 assert.equal(sDef.ok, true);
 const sList = await ownerDesk({task: grpTask}, {action: 'secret', op: 'list'});
 assert.ok(Array.isArray(sList.secrets));
 const sRm = await ownerDesk({task: grpTask}, {action: 'secret', op: 'remove', name: 'grp-test'});
 assert.equal(sRm.ok, true);
 const sAlias = await ownerDesk({task: grpTask}, {action: 'settings', key: 'ownerAliases', value: []});
 assert.equal(sAlias.ok, true);
 const sGh = await ownerDesk({task: grpTask}, {action: 'settings', key: 'ownerDirectGithub', value: true});
 assert.equal(sGh.ok, true);
 // Owner-approved non-owner tasks can define/list/save secrets (overwrite waits for direct approval) but only owner tasks can remove them.
 const approvedTask = {id: 'ta', space_id: 'c1', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: false, ownerApproved: true, isPrivate: false, chatId: 'oc_g', senderId: 'ou_m'})};
 const {ownerReleased} = await import('../core/access/disclosure.ts');
 const {unbackedClaims} = await import('../core/conversation/sent-checks.ts');
 const {sessionHome} = await import('../core/container/files.ts');
 assert.equal(ownerReleased(approvedTask), true);
 assert.equal(can(approvedTask, 'config.change', {body: {action: 'secret', op: 'save', name: 'x'}}), null, 'non-owner ownerApproved may save secrets');
 assert.ok(can(approvedTask, 'config.change', {body: {action: 'secret', op: 'remove', name: 'x'}}) !== null, 'non-owner ownerApproved must not remove secret');
 await assert.rejects(() => ownerDesk({task: approvedTask}, {action: 'secret', op: 'remove', name: 'grp-file'}), e => e.statusCode === 403);
 assert.equal(canPushProtectedBranch(approvedTask, 'github'), true);
 // ownerApproved prompt notes emit 【本人已批准】 / 【Owner-approved】 instead of 【他人】 / 【Not the owner】
 const {turnNote, messageNotes} = await import('../prompts/turn.mjs');
 const approvedTurn = turnNote({space: 'c1', mode: 'work', ownerControl: false, ownerApproved: true, chat: {kind: 'group', askerType: 'member'}});
 assert.ok(
  (approvedTurn.includes('【本人已批准】') || approvedTurn.includes('【Owner-approved】'))
   && !approvedTurn.includes('【他人】')
   && !approvedTurn.includes('【Not the owner】'),
 );
 const approvedPerm = messageNotes.permission('work', {ownerApproved: true});
 assert.ok(approvedPerm.includes('亲自批准') || approvedPerm.includes('Personally approved'));
 // secret op=save via file (jsonMap + auto-delete), value, and match (never returns secret value) — owner task only
 await ownerDesk({task: grpTask}, {action: 'secret', op: 'define', name: 'grp-file', title: 'T', fields: [{key: 'url', label: 'URL', secret: false}, {key: 'token', label: 'Token'}]});
 const approvedSaved = await ownerDesk({task: approvedTask}, {action: 'secret', op: 'save', name: 'grp-file', field: 'url', value: 'https://approved.invalid'});
 assert.equal(approvedSaved.ok, true);
 const sessDir = sessionHome(grpTask);
 mkdirSync(sessDir, {recursive: true});
 const credFile = join(sessDir, 'pair.json');
 writeFileSync(credFile, JSON.stringify({url: 'https://example.invalid', data: {token: 'tok_secret_123456'}}));
 const fSaved = await ownerDesk({task: grpTask}, {action: 'secret', op: 'save', name: 'grp-file', file: '/session/pair.json', jsonMap: {url: 'url', token: 'data.token'}});
 assert.equal(fSaved.ok, true);
 assert.equal(existsSync(credFile), false, 'source secret file should be auto-deleted');
 assert.ok(!JSON.stringify(fSaved).includes('tok_secret_123456'));
 const vSaved = await ownerDesk({task: grpTask}, {action: 'secret', op: 'save', name: 'grp-file', field: 'token', value: 'tok_direct_987654'});
 assert.equal(vSaved.ok, true);
 assert.ok(!JSON.stringify(vSaved).includes('tok_direct_987654'));
 const mTask = {...grpTask, prompt: 'token is tok_match_abcdef123'};
 const mSaved = await ownerDesk({task: mTask}, {action: 'secret', op: 'save', name: 'grp-file', field: 'token', match: 'tok_match_'});
 assert.equal(mSaved.ok, true);
 // unbackedClaims: external platform permission wording is no longer false-positived; bogus Herald egress claim still caught
 assert.deepEqual(unbackedClaims(grpTask, '全郡的后台可编辑权限已生效，同时多维表格的链接分享已关闭。'), []);
 assert.ok(unbackedClaims(grpTask, '出站写权限已经放行。').length > 0);
 // Primary workspace members cannot touch owner-only settings (including executor.main/order)
 for (const key of ['ownerAliases', 'ownerDirectGithub', 'executor.main', 'executor.order', 'preferences.dashboardCompleteNotice']) {
  assert.equal(valueOnly({action: 'settings', key, value: []}), false, `valueOnly must exclude ${key}`);
  assert.ok(can(memTask, 'config.change', {body: {action: 'settings', key, value: []}}) !== null, `expected ${key} refused for non-owner`);
 }
 // Direct requests and extension installs cannot be approved by another task via owner_config action=op
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created,direct) VALUES('aa11bb','other-task','sample.review','fp1','review','pending',?,1)").run(now());
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES('cc22dd','other-task','extension.install','fp2','ext','pending',?)").run(now());
 await assert.rejects(() => ownerDesk({task: dmTask}, {action: 'op', id: 'aa11bb', approve: true}), e => e.statusCode === 403);
 await assert.rejects(() => ownerDesk({task: dmTask}, {action: 'op', id: 'cc22dd', approve: true}), e => e.statusCode === 403);
 // git_remote protected branch push parity with ownerDirectGithub
 assert.equal(canPushProtectedBranch(grpTask, 'github'), true);
 assert.equal(canPushProtectedBranch(grpTask, 'gitlab'), false);
 assert.equal(canPushProtectedBranch(memTask, 'github'), false);
 await ownerDesk({task: grpTask}, {action: 'settings', key: 'ownerDirectGithub', value: false});
 assert.equal(canPushProtectedBranch(grpTask, 'github'), false);
 await ownerDesk({task: grpTask}, {action: 'settings', key: 'ownerDirectGithub', value: true});

 // 6. core/usage-model.ts
 const um = await import('../core/usage-model.ts');
 assert.equal(um.cacheReadOf({cache_read_tokens: 42}), 42);
 assert.equal(um.cacheReadOf({cache_read_input_tokens: 100}), 100);
 assert.equal(um.cacheReadOf({cached_tokens: 77}), 77);
 assert.equal(um.cacheHitRate(10, 10, 80), 0.8);
 assert.equal(um.cacheHitRate(0, 0, 0), null);
 assert.equal(um.inferUsageProvider('claude-code', 'claude-opus-5-5'), 'anthropic');
 assert.equal(um.inferUsageProvider('claude-code', 'deepseek-v4', 'https://api.deepseek.com'), 'deepseek');
 assert.equal(um.realAnthropicCostUsd('claude-code', 1.5, 'claude-opus-5-5'), 1.5);
 assert.equal(um.realAnthropicCostUsd('claude-code', 1.5, 'kimi-k2', 'https://api.moonshot.cn'), 0);

 // 7. toolManifest stability across owner/member (guest isolated)
 const {extensions} = await import('../core/extensions.ts');
 const {toolManifest, extensionCall} = await import('../core/extension-hooks.ts');
 const {tools} = await import('../core/extension-loader.ts');
 tools.set('owner_only_test', {tool: {description: 'owner only', inputSchema: {type: 'object'}, audience: ['owner'], run: async () => ({ok: true})}});
 t.after(() => { tools.delete('owner_only_test'); extensions.length = 0; });
 const ownerM = toolManifest(dmTask);
 const memberTask = {id: 'tm', space_id: 'c1', mode: 'qa', origin: JSON.stringify({isOwner: false, isPrivate: false, chatId: 'oc_g'})};
 const memberM = toolManifest(memberTask);
 const guestTask = {id: 'tg2', space_id: 'guest', mode: 'work', origin: JSON.stringify({cli: true, cliUser: 'u1'})};
 const guestM = toolManifest(guestTask);
 assert.ok(ownerM.tools.some(x => x.name === 'owner_only_test'));
 assert.ok(memberM.tools.some(x => x.name === 'owner_only_test'), 'member manifest matches owner for cache stability');
 assert.ok(!guestM.tools.some(x => x.name === 'owner_only_test'), 'guest manifest stays isolated');
 assert.throws(() => extensionCall(memberTask, {tool: 'owner_only_test'}), e => e.statusCode === 403);
});
