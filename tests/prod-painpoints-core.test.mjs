import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-painpoints-core-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'master.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Herald'},
 owner: {name: 'Owner', aliases: ['老板']},
 defaultLocale: 'zh-CN',
 cli: {keyPrefix: 'tic_'},
 privacy: {hideSelf: true, selfNames: ['Codex', 'Claude Code']},
 companyMarkers: {otherco: ['SecretCorp']},
});

const {db, now, hash, saveCredential, setSetting, setUserMeta} = await import('../core/store.ts');
db.exec('PRAGMA foreign_keys=OFF');
const {addChannel} = await import('../core/channel.ts');
const {enqueue, outboundProblems} = await import('../core/conversation/outbound.ts');
const {record, registerChat} = await import('../core/conversation/chats.ts');
const {undelivered} = await import('../core/conversation/connectors.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {messagesRoutes} = await import('../core/broker/routes/messages.ts');
const {handleFailure} = await import('../core/harness-failover.ts');
const {harnesses} = await import('../core/harness-registry.ts');
const {sessionHome} = await import('../core/container/files.ts');
const {withLocale} = await import('../core/i18n/server.ts');
const agyModule = await import('../harnesses/antigravity/harness.ts');
const agyHarness = agyModule.default;
const {isReadOnlyEhrEmployeesApi, canUseBotIdentityForApi, withoutIdentity} = await import('../channels/feishu/tool.ts');

const broker = fastify();
lifecycleRoutes(broker);
messagesRoutes(broker);

addChannel({
 id: 'feishu',
 label: 'Feishu',
 appName: '飞书',
 description: '',
 scenes: {primary: true},
 config: {save: 'bot'},
 threads: true,
 start() {},
 async deliver() { return 'om_sent'; },
});

db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('team','Team','company',?)").run(now());
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('private','Private','personal',?)").run(now());
db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('owner','Owner','owner',?,?)").run(now(), now());
saveCredential('team', 'feishu', {enabled: true, appId: 'cli_bot', appSecret: 'sec', ownerId: 'owner', privateChatId: 'oc_owner_dm'});
setSetting('supervisor', {spaceId: 'team', kind: 'feishu', appId: 'cli_bot'});
setSetting('collab', {aliases: ['Herald', 'Owner', '老板']});
registerChat('cli_bot', 'team', 'oc_grp_algo', {name: '算法攻关群', kind: 'group', member: 1});
registerChat('cli_bot', 'team', 'oc_grp_deny', {name: '项目核心群', kind: 'group', member: 1});

after(async () => {
 await broker.close();
 db.close();
 rmSync(root, {recursive: true, force: true});
});

function createTask({id = randomUUID(), space = 'team', title = '测试任务', prompt = '执行任务', status = 'running', mode = 'work', origin = {}, attempts = 1, executor = 'antigravity', sessionKey = null, error = ''}) {
 const ts = now();
 db.prepare('INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved,attempts,executor,session_key,error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
  .run(id, space, title, prompt, status, mode, JSON.stringify(origin), ts, ts, ts, attempts, executor, sessionKey, error);
 const token = randomBytes(24).toString('hex');
 db.prepare('INSERT INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)')
  .run(hash(token), id, space, Date.now() + 600_000);
 return {id, token};
}

test('P0-1: outbound secret boundary never false-triggers on *Theoretic/*.pdf while catching real keys and cross-company leaks', () => {
 const group = {platform: 'feishu', appId: 'cli_bot', chatId: 'oc_grp_algo', isPrivate: false, configSpace: 'team'};

 // Production false-positive filenames must pass cleanly
 for (const safe of [
  '附件 C6_InfoTheoretic_2026.pdf 已上传',
  '请看 C6_InfoTheoretic_20260401.pdf 的第三章',
  'Semantic_20260101.pdf 和 Static_20260101.pdf 均已核对',
  '文件名 task-1234567890abcdef.log 正常',
  '大写标识符 TIC_abcd1234efgh 不是 CLI 密钥',
  '我们用 MCP 和 CLAUDE.md 配了 Claude / DeepSeek 评测，按主控指令与路由验证核对完毕',
 ]) {
  assert.deepEqual(outboundProblems(group, safe, '', []), [], `should not block: ${safe}`);
 }

 // Real secrets must be blocked
 for (const secret of [
  'tic_abcd1234efgh',
  '你的 key 是 tic_abcd1234efgh 请收好',
  'token=tic_abcd1234efgh',
  'herald_abcd1234efgh',
  'sk-1234567890abcdef1234',
  'ghp_12345678901234567890',
  'glpat-123456789012345',
  'AKIAIOSFODNN7EXAMPLE',
  'Bearer ' + 'a'.repeat(24),
  'app_secret: topsecret999',
 ]) {
  assert.ok(outboundProblems(group, secret, '', []).includes('密钥或凭据'), `must block: ${secret}`);
 }

 // Cross-company taint and internal server paths remain protected
 assert.deepEqual(outboundProblems(group, 'SecretCorp 的排期', '', ['otherco']), ['其他公司的名称（SecretCorp）']);
 assert.ok(outboundProblems(group, '日志在 /dev/shm/herald/run.log', '', []).includes('服务器内部路径或地址'));

 // Valid JSON replies in groups are not silently swallowed (rawData removed)
 const outId = enqueue(group, '{"status":"ok","items":[1,2,3]}', {taskId: randomUUID(), kind: 'result'});
 const row = db.prepare('SELECT status, error FROM outbox WHERE id=?').get(outId);
 assert.equal(row.status, 'pending');
 assert.equal(row.error, '');
});

test('P0-1: POST /send allows normal short replies (PROBE_TEXT removed) while still rejecting empty messages', async () => {
 const origin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_grp_algo', isPrivate: false, isOwner: true, senderId: 'owner'};
 const {token} = createTask({origin});
 for (const text of ['好', '行', 'OK', '1', 'hi']) {
  const res = await broker.inject({
   method: 'POST', url: '/send',
   headers: {authorization: `Bearer ${token}`},
   payload: {text},
  });
  assert.equal(res.statusCode, 200, `short reply "${text}" should succeed: ${res.body}`);
 }
 const empty = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${token}`},
  payload: {text: '   '},
 });
 assert.equal(empty.statusCode, 400);
});

test('P0-2: POST /failure still alerts owner when a task becomes blocked after sending an earlier message receipt', async () => {
 const origin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_grp_algo', isPrivate: false, isOwner: false, senderId: 'u_alice', senderName: 'Alice'};
 const {id, token} = createTask({title: '大规模 DPA4 基准测试', origin, attempts: 1, executor: 'codex'});

 // Simulate an earlier progress receipt (kind='message') already sent to the group
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,?,?,?,?,'message','sent')")
  .run(randomUUID(), id, JSON.stringify(origin), '收到，正在跑实验…', now());

 const res = await broker.inject({
  method: 'POST', url: '/failure',
  headers: {authorization: `Bearer ${token}`},
  payload: {error: 'fatal crash in worker'},
 });
 assert.equal(res.statusCode, 200);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status, 'blocked');

 const notices = db.prepare("SELECT body, ref FROM outbox WHERE task_id=? AND kind='notice'").all(id);
 assert.equal(notices.length, 1, 'owner must be notified even after a prior kind=message receipt');
 assert.match(notices[0].body, /大规模 DPA4 基准测试/);
 assert.match(notices[0].body, /fatal crash in worker/);
 assert.match(notices[0].body, /回执|进展/);
 assert.equal(notices[0].ref, 'blocked:1');

 // If a final result was already sent, blocked alert should be skipped
 const {id: id2, token: tok2} = createTask({title: '已有最终结果任务', origin, attempts: 1, executor: 'codex'});
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,?,?,?,?,'result','sent')")
  .run(randomUUID(), id2, JSON.stringify(origin), '最终结论如下', now());
 await broker.inject({method: 'POST', url: '/failure', headers: {authorization: `Bearer ${tok2}`}, payload: {error: 'late exit'}});
 assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE task_id=? AND kind='notice'").get(id2).n, 0);
});

test('P0-2: POST /result and POST /failure enforce CAS optimistic lock (status=running AND attempts=?)', async () => {
 const origin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_grp_algo', isPrivate: false, isOwner: true, senderId: 'owner'};

 // Case 1: task was requeued (status='queued') before stale worker posts /result
 const {id: qId, token: qTok} = createTask({status: 'queued', origin, attempts: 1});
 const resQ = await broker.inject({
  method: 'POST', url: '/result',
  headers: {authorization: `Bearer ${qTok}`},
  payload: {text: 'stale result should not overwrite'},
 });
 assert.equal(resQ.statusCode, 200);
 assert.equal(resQ.json().ignored, true);
 const rowQ = db.prepare('SELECT status, result FROM tasks WHERE id=?').get(qId);
 assert.equal(rowQ.status, 'queued');
 assert.equal(rowQ.result, '');
 assert.equal(db.prepare('SELECT count(*) n FROM outbox WHERE task_id=?').get(qId).n, 0);

 // Case 2: task was requeued before stale worker posts /failure
 const resQF = await broker.inject({
  method: 'POST', url: '/failure',
  headers: {authorization: `Bearer ${qTok}`},
  payload: {error: 'stale error'},
 });
 assert.equal(resQF.statusCode, 200);
 assert.equal(resQF.json().ignored, true);
 assert.equal(db.prepare('SELECT status, error FROM tasks WHERE id=?').get(qId).status, 'queued');

 // Case 3: duplicate /result after completion is safely ignored without duplicate outbox delivery
 const {id: cId, token: cTok} = createTask({status: 'running', origin, attempts: 2});
 const first = await broker.inject({method: 'POST', url: '/result', headers: {authorization: `Bearer ${cTok}`}, payload: {text: '首次正式完成结论'}});
 assert.equal(first.statusCode, 200);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(cId).status, 'complete');
 const second = await broker.inject({method: 'POST', url: '/result', headers: {authorization: `Bearer ${cTok}`}, payload: {text: '重复提交结果'}});
 assert.equal(second.statusCode, 200);
 assert.equal(second.json().ignored, true);
 assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE task_id=? AND kind='result'").get(cId).n, 1);

 // Case 4: cancelled / paused task cannot be overwritten by stale /result or /failure
 for (const st of ['cancelled', 'paused']) {
  const {id: sId, token: sTok} = createTask({status: st, origin, attempts: 1});
  const r = await broker.inject({method: 'POST', url: '/result', headers: {authorization: `Bearer ${sTok}`}, payload: {text: 'should fail'}});
  assert.equal(r.statusCode, 403);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(sId).status, st);
 }
});

test('P0-2: Antigravity 404 NOT_FOUND resets session on first failure and fails over to backup harness on second', () => {
 assert.equal(agyHarness.refused('{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}'), true);
 assert.equal(agyHarness.refused('rpc error: code 404'), true);
 assert.equal(agyHarness.refused('Requested entity was not found'), true);
 assert.equal(agyHarness.refused('SyntaxError: unexpected token'), false);

 // Register antigravity and a ready backup harness in memory for failover test
 const prevAgy = harnesses.get('antigravity');
 const prevBackup = harnesses.get('backup-test');
 harnesses.set('antigravity', {...agyHarness, dir: root, ready: () => ({ok: true})});
 harnesses.set('backup-test', {
  id: 'backup-test',
  label: 'BackupTest',
  launch: {where: 'container', runner: 'run.mjs'},
  ready: () => ({ok: true}),
  hasSession: () => false,
  dir: root,
 });
 setSetting('executorOrder', ['antigravity', 'backup-test']);

 try {
  const origin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_grp_algo', isPrivate: false, isOwner: true};
  const {id} = createTask({origin, executor: 'antigravity', sessionKey: 'sess_agy_404', status: 'running'});
  const taskRow = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  const agyDir = join(sessionHome(taskRow), 'antigravity');
  mkdirSync(agyDir, {recursive: true});
  writeFileSync(join(agyDir, 'conversation.json'), JSON.stringify({id: 'stale-conv-1'}));
  writeFileSync(join(agyDir, 'usage-prev.json'), JSON.stringify({conversation: 'stale-conv-1', usage: {}}));
  db.prepare("UPDATE tasks SET session_id='stale-conv-1' WHERE id=?").run(id);

  const err404 = 'Antigravity 未完成本轮（退出码 1，事件 0）：{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}';

  // First 404: clear session files + rotate + requeue on antigravity
  const t1 = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  const action1 = handleFailure(t1, err404, '');
  assert.equal(action1, 'retry-fresh-session');
  assert.equal(existsSync(join(agyDir, 'conversation.json')), false, 'stale conversation.json must be cleared');
  assert.equal(existsSync(join(agyDir, 'usage-prev.json')), false, 'stale usage-prev.json must be cleared');
  const after1 = db.prepare('SELECT status, executor, session_id, error FROM tasks WHERE id=?').get(id);
  assert.equal(after1.status, 'queued');
  assert.equal(after1.executor, 'antigravity');
  assert.equal(after1.session_id, null);
  assert.match(after1.error, /^【上下文已重置】/);

  // Second 404 after reset: failover to backup harness
  db.prepare("UPDATE tasks SET status='running', attempts=attempts+1 WHERE id=?").run(id);
  const t2 = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  const action2 = handleFailure(t2, 'HTTP 404: Requested entity was not found', '');
  assert.equal(action2, 'takeover');
  const after2 = db.prepare('SELECT status, executor, origin FROM tasks WHERE id=?').get(id);
  assert.equal(after2.status, 'queued');
  assert.equal(after2.executor, 'backup-test');
  assert.equal(JSON.parse(after2.origin).executorAuto, true);
 } finally {
  if (prevAgy) harnesses.set('antigravity', prevAgy); else harnesses.delete('antigravity');
  if (prevBackup) harnesses.set('backup-test', prevBackup); else harnesses.delete('backup-test');
 }
});

test('P0-3: calledByName recognizes leading Latin+CJK and trailing vocative without triggering on third-person/mentions', () => {
 let seq = 0;
 const say = (senderId, text, mentions = []) => record('team', 'cli_bot', {
  messageId: 'mc_' + (++seq),
  chatId: 'oc_grp_algo',
  senderId,
  senderName: senderId,
  senderType: 'user',
  text,
  mentions,
  created: now(),
  source: 'event',
  isPrivate: false,
 }, 'bot_open', 'owner').row;

 // Leading Latin alias directly followed by Chinese characters
 assert.equal(say('owner', 'Herald继续扩大规模把剩下任务跑完').addressed, 1);
 assert.equal(say('owner', 'Herald帮我看一下这个报错').addressed, 1);
 assert.equal(say('owner', 'herald直接提交吧').addressed, 1);

 // Trailing vocative (production case + variants)
 assert.equal(say('owner', '尽可能把计算用DPA4完成，DPA3已经淘汰了，Herald').addressed, 1);
 assert.equal(say('owner', '尽可能把计算用DPA4完成，DPA3已经淘汰了，Herald。').addressed, 1);
 assert.equal(say('owner', '把这份结果整理发一下 Herald').addressed, 1);
 assert.equal(say('owner', '第一行说明\n尽可能把计算用DPA4完成，Herald').addressed, 1);

 // Third-person / quoting / mentioning others / non-owner must NOT trigger addressed=1
 for (const text of [
  '让 Herald 去做这件事',
  '刚跟他说 Herald',
  '你去问 Herald',
  '我在研究 Herald',
  '我选的是，Herald',
  '负责人：Herald',
  'Herald123 不是别名',
 ]) {
  assert.equal(say('owner', text).addressed, 0, `third-person should not address: ${text}`);
 }
 assert.equal(say('owner', '尽可能把计算用DPA4完成，Herald', ['u_other']).addressed, 0);
 assert.equal(say('owner', '@同事 Herald帮我看下', ['u_other']).addressed, 0);
 assert.equal(say('u_colleague', 'Herald继续扩大规模').addressed, 0);
 assert.equal(say('u_colleague', '尽可能把计算用DPA4完成，DPA3已经淘汰了，Herald').addressed, 0);
});

test('P0-4: undelivered owner alert includes target group name, summary, concise error, and 230035 permission hint (zh & en)', () => {
 const origin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_grp_deny', isPrivate: false};
 const {id: taskId} = createTask({title: '每日实验进展汇总', origin});
 const outboxId = randomUUID();
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,?,?,?,?,'result','sending')")
  .run(outboxId, taskId, JSON.stringify(origin), '这是完整的结果正文内容', now());

 // zh-CN notice
 setUserMeta('owner', 'language', {locale: 'zh-CN'});
 undelivered(
  {id: outboxId, task_id: taskId, origin: JSON.stringify(origin), body: '这是完整的结果正文内容', kind: 'result', attempts: 0, created: now()},
  '飞书拒绝（230035）：Send Message Permission deny',
  {id: taskId, space_id: 'team', title: '每日实验进展汇总'},
  true,
 );
 const zhNotice = db.prepare("SELECT body FROM outbox WHERE json_extract(origin,'$.privateOnly')=1 ORDER BY rowid DESC LIMIT 1").get().body;
 assert.match(zhNotice, /项目核心群/);
 assert.match(zhNotice, /每日实验进展汇总/);
 assert.match(zhNotice, /230035/);
 assert.match(zhNotice, /目标群限制发言权限，需将机器人设为管理员或放开发言/);

 // English notice + body summary fallback when task_id is null
 setUserMeta('owner', 'language', {locale: 'en'});
 const outboxId2 = randomUUID();
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,NULL,?,?,?,'message','sending')")
  .run(outboxId2, JSON.stringify(origin), 'Fallback message body preview for owner alert', now());
 undelivered(
  {id: outboxId2, task_id: null, origin: JSON.stringify(origin), body: 'Fallback message body preview for owner alert', kind: 'message', attempts: 0, created: now()},
  'code 230035: Send Message Permission deny',
  null,
  true,
 );
 const enNotice = db.prepare("SELECT body FROM outbox WHERE json_extract(origin,'$.privateOnly')=1 ORDER BY rowid DESC LIMIT 1").get().body;
 assert.match(enNotice, /项目核心群/);
 assert.match(enNotice, /Fallback message body preview/);
 assert.match(enNotice, /230035/);
 assert.match(enNotice, /The target group restricts posting/);
 setUserMeta('owner', 'language', {locale: 'zh-CN'});
});

test('P1-7: Feishu GET /open-apis/ehr/v1/employees allows read-only bot identity strictly for owner', () => {
 const ownerTask = {mode: 'work', origin: JSON.stringify({platform: 'feishu', isOwner: true, senderId: 'owner'})};
 const dashOwnerTask = {mode: 'work', origin: JSON.stringify({platform: 'dashboard', isOwner: true, userId: 'owner'})};
 const memberTask = {mode: 'work', origin: JSON.stringify({platform: 'feishu', isOwner: false, senderId: 'u_alice'})};
 const overheardTask = {mode: 'qa', origin: JSON.stringify({platform: 'feishu', isOwner: true, implicit: true, senderId: 'owner'})};

 // Allowed owner read-only EHR employee queries
 for (const raw of [
  ['api', 'GET', '/open-apis/ehr/v1/employees'],
  ['api', 'GET', '/open-apis/ehr/v1/employees?status=2&page_size=100'],
  ['api', 'GET', '/open-apis/ehr/v1/employees', '--params', '{"status":2,"page_size":100}'],
  ['api', 'GET', '/open-apis/ehr/v1/employees', '--page-all', '--as', 'bot'],
 ]) {
  const cleaned = withoutIdentity(raw);
  assert.equal(isReadOnlyEhrEmployeesApi(cleaned), true, `should allow: ${raw.join(' ')}`);
  assert.equal(canUseBotIdentityForApi(cleaned, ownerTask), true);
  assert.equal(canUseBotIdentityForApi(cleaned, dashOwnerTask), true);
  assert.equal(canUseBotIdentityForApi(cleaned, memberTask), false, 'non-owner must never use bot identity');
  assert.equal(canUseBotIdentityForApi(cleaned, overheardTask), false, 'overheard task must never use bot identity');
 }

 // Disallowed methods, endpoints, traversal, and write flags
 for (const bad of [
  ['api', 'POST', '/open-apis/ehr/v1/employees'],
  ['api', 'PUT', '/open-apis/ehr/v1/employees'],
  ['api', 'DELETE', '/open-apis/ehr/v1/employees'],
  ['api', 'GET', '/open-apis/ehr/v1/employees/emp_123'],
  ['api', 'GET', '/open-apis/ehr/v1/employees/../other'],
  ['api', 'GET', '/open-apis/contact/v3/users'],
  ['api', 'GET', '/open-apis/ehr/v1/employees', '--data', '{"a":1}'],
  ['api', 'GET', '/open-apis/ehr/v1/employees', '-X', 'POST'],
  ['api', 'GET', '/open-apis/ehr/v1/employees', '--', '--data', 'x'],
 ]) {
  assert.equal(isReadOnlyEhrEmployeesApi(bad), false, `must reject: ${bad.join(' ')}`);
  assert.equal(canUseBotIdentityForApi(bad, ownerTask), false);
 }
});

test('P1-8: group task send_message(to=owner) prepends concise bilingual source anchor unless already present or question', async () => {
 const groupOrigin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_grp_algo', isPrivate: false, isOwner: true, senderId: 'owner'};
 const {id, token} = createTask({origin: groupOrigin});

 // Normal group -> owner DM gets Chinese anchor
 const r1 = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${token}`},
  payload: {to: 'owner', text: '实验已经收敛，loss 降到 0.02'},
 });
 assert.equal(r1.statusCode, 200, r1.body);
 const b1 = db.prepare('SELECT body FROM outbox WHERE id=?').get(r1.json().id).body;
 assert.equal(b1, `〔来自「算法攻关群」· 任务 ${id.slice(0, 8)}〕\n实验已经收敛，loss 降到 0.02`);

 // Already mentions group name -> no duplicate anchor
 const r2 = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${token}`},
  payload: {to: 'owner', text: '算法攻关群的评测已完成'},
 });
 assert.equal(db.prepare('SELECT body FROM outbox WHERE id=?').get(r2.json().id).body, '算法攻关群的评测已完成');

 // Already mentions 8-char task ID -> no duplicate anchor
 const r3 = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${token}`},
  payload: {to: 'owner', text: `任务 ${id.slice(0, 8)} 已完成`},
 });
 assert.equal(db.prepare('SELECT body FROM outbox WHERE id=?').get(r3.json().id).body, `任务 ${id.slice(0, 8)} 已完成`);

 // question=true -> no source anchor prepended
 const r4 = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${token}`},
  payload: {to: 'owner', question: true, text: '要继续跑下一批吗？'},
 });
 assert.doesNotMatch(db.prepare('SELECT body FROM outbox WHERE id=?').get(r4.json().id).body, /^〔来自/);

 // English owner locale -> English anchor
 setUserMeta('owner', 'language', {locale: 'en'});
 const r5 = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${token}`},
  payload: {to: 'owner', text: 'Benchmark finished cleanly.'},
 });
 const b5 = db.prepare('SELECT body FROM outbox WHERE id=?').get(r5.json().id).body;
 assert.equal(b5, `[From "算法攻关群" · task ${id.slice(0, 8)}]\nBenchmark finished cleanly.`);
 setUserMeta('owner', 'language', {locale: 'zh-CN'});

 // Private chat origin -> no anchor
 const privOrigin = {platform: 'feishu', configSpace: 'team', appId: 'cli_bot', chatId: 'oc_owner_dm', isPrivate: true, isOwner: true, senderId: 'owner'};
 const {token: pTok} = createTask({origin: privOrigin});
 const r6 = await broker.inject({
  method: 'POST', url: '/send',
  headers: {authorization: `Bearer ${pTok}`},
  payload: {to: 'owner', text: '私聊任务直接汇报'},
 });
 assert.equal(db.prepare('SELECT body FROM outbox WHERE id=?').get(r6.json().id).body, '私聊任务直接汇报');
});
