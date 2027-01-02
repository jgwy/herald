// Background work, retention, group admission and dashboard payloads.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';

const dataDir = mkdtempSync(join(tmpdir(), 'herald-background-'));
const keyFile = join(dataDir, 'master.key');
writeFileSync(keyFile, randomBytes(32));
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN'});
process.env.HERALD_DATA = dataDir;
process.env.HERALD_KEY = keyFile;
process.env.TZ = 'UTC';

const {db, hash, now, saveCredential, setSetting} = await import('../core/store.ts');
const {setActor} = await import('../core/auth/guard.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {stateRoutes} = await import('../core/api/state.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
const {runRetention} = await import('../core/tasks/retention.ts');
const {dailyBrief} = await import('../core/tasks/upkeep.ts');
const {ambientCollect} = await import('../core/conversation/inbound/admission.ts');
const {ROLES} = await import('../core/harness-registry.ts');
const {taskRole} = await import('../core/conversation/conversation.ts');
const {sessionKeyFor} = await import('../core/conversation/chats.ts');

test.after(() => {
 try { db.close(); } catch {}
 rmSync(dataDir, {recursive: true, force: true});
});

function makeWorkerToken(taskId, spaceId = 'private') {
 const token = `tok-${taskId}`;
 db.prepare('INSERT OR REPLACE INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)')
  .run(hash(token), taskId, spaceId, Date.now() + 3600e3);
 return token;
}

test('distill and implicit failures cancel without DM alerts, and distill results never post to chat', async () => {
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('c1','Test','company',?)").run(now());
 setSetting('supervisor', {space: 'private', kind: 'feishu', appId: 'sup-app'});
 saveCredential('private', 'feishu', {enabled: true, appId: 'sup-app', privateChatId: 'oc_owner'});

 const broker = Fastify();
 lifecycleRoutes(broker);
 await broker.ready();

 const ts = now();
 // 1. Distill task failure -> cancelled, no outbox notice
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,executor) VALUES('t_df','c1','整理知识：test','p','running','distill',?,?,?,'antigravity')")
  .run(JSON.stringify({platform: 'feishu', appId: 'app1', chatId: 'oc_grp1', isPrivate: false}), ts, ts);
 const tokDf = makeWorkerToken('t_df', 'c1');
 const resDf = await broker.inject({method: 'POST', url: '/failure', headers: {authorization: `Bearer ${tokDf}`}, payload: {error: 'timeout boom'}});
 assert.equal(resDf.statusCode, 200);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('t_df').status, 'cancelled');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE task_id=?').get('t_df').n, 0);

 // 2. Implicit (旁听) task failure -> cancelled, no outbox notice
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,executor) VALUES('t_if','c1','旁听：test','p','running','qa',?,?,?,'antigravity')")
  .run(JSON.stringify({platform: 'feishu', appId: 'app1', chatId: 'oc_grp1', isPrivate: false, implicit: true}), ts, ts);
 const tokIf = makeWorkerToken('t_if', 'c1');
 const resIf = await broker.inject({method: 'POST', url: '/failure', headers: {authorization: `Bearer ${tokIf}`}, payload: {error: 'boom'}});
 assert.equal(resIf.statusCode, 200);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('t_if').status, 'cancelled');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE task_id=?').get('t_if').n, 0);

 // 3. Distill task result with non-silent text -> never enqueues chat/DM outbox message
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,executor) VALUES('t_dr','c1','整理知识：res','p','running','distill',?,?,?,'antigravity')")
  .run(JSON.stringify({platform: 'feishu', appId: 'app1', chatId: 'oc_grp1', isPrivate: true}), ts, ts);
 const tokDr = makeWorkerToken('t_dr', 'c1');
 const resDr = await broker.inject({method: 'POST', url: '/result', headers: {authorization: `Bearer ${tokDr}`}, payload: {text: '我已经整理好了知识库'}});
 assert.equal(resDr.statusCode, 200);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE task_id=?').get('t_dr').n, 0);

 // 4. dailyBrief excludes distill and cancelled implicit tasks
 const savedDocs = [];
 dailyBrief(ts.slice(0, 10), p => savedDocs.push(p));
 assert.equal(savedDocs.length, 0);

 await broker.close();
});

test('runRetention auto-closes background/stale blocked tasks and expires orphaned approvals', async () => {
 const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('b_dist','private','d','p','blocked','distill','{}',?,?)").run(daysAgo(1), daysAgo(1));
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('b_imp','private','i','p','blocked','qa',?,?,?)").run(JSON.stringify({implicit: true}), daysAgo(1), daysAgo(1));
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('b_old','private','o','p','blocked','work','{}',?,?)").run(daysAgo(10), daysAgo(8));
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('b_fresh','private','f','p','blocked','work','{}',?,?)").run(daysAgo(1), daysAgo(1));
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('t_done','private','done','p','complete','work','{}',?,?)").run(daysAgo(1), daysAgo(1));

 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES('ap_orph','missing_task','bash','fp1','s','pending',?)").run(daysAgo(0));
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES('ap_done','t_done','bash','fp4','s','pending',?)").run(daysAgo(0));
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES('ap_old','b_fresh','bash','fp2','s','pending',?)").run(daysAgo(3));
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES('ap_keep','b_fresh','bash','fp3','s','pending',?)").run(daysAgo(0));

 const summary = await runRetention();
 assert.ok(summary.blockedClosed >= 3);
 assert.ok(summary.approvalsExpired >= 2);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('b_dist').status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('b_imp').status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('b_old').status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('b_fresh').status, 'blocked');
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get('ap_orph').status, 'expired');
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get('ap_done').status, 'pending');
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get('ap_old').status, 'expired');
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get('ap_keep').status, 'pending');
});

test('ambientCollect allows lively banter and respects short cooldown', async () => {
 setSetting('collab', {implicitReplies: true, ambientMinutes: 5, ambientDailyMax: 30});
 saveCredential('c1', 'feishu', {enabled: true, appId: 'amb-app', ownerId: 'u_owner'});
 const ch = {id: 'feishu', appName: 'Feishu', globalGroups: false};
 const cfg = {appId: 'amb-app', ownerId: 'u_owner'};

 const insertMsg = (id, text) => {
  const ts = now();
  db.prepare("INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,created,source,addressed,for_owner,implicit) VALUES(?,'c1','amb-app','oc_amb',?,'u1','Alice','user',?,?,'event',0,0,0)")
   .run(id, id, text, ts);
  return {messageId: id, chatId: 'oc_amb', senderId: 'u1', senderName: 'Alice', senderType: 'user', text, mentions: [], created: ts, isPrivate: false, source: 'event'};
 };

 // Short lively banter is allowed through so Herald can chime in naturally
 const m1 = insertMsg('msg_banter', '今晚吃火锅还是烧烤');
 ambientCollect('c1', ch, cfg, m1, {id: 'msg_banter'}, 10);
 await new Promise(r => setTimeout(r, 120));
 assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.chatId')='oc_amb'").get().n, 1);

 // Cooldown active (3 min) -> immediate follow-up does not double-fire
 const m2 = insertMsg('msg_cd', '我也看到同一个报错了，配置文件是不是没更新？');
 ambientCollect('c1', ch, cfg, m2, {id: 'msg_cd'}, 10);
 await new Promise(r => setTimeout(r, 80));
 assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.chatId')='oc_amb'").get().n, 1);
});

test('/api/state trims list result/usage while /api/tasks/:id returns full payload', async () => {
 const app = Fastify();
 app.addHook('preHandler', async req => {
  setActor(req, {userId: 'owner', displayName: 'Owner', role: 'owner', spaces: ['private', 'shared', 'c1'], isOwner: true});
 });
 stateRoutes(app);
 tasksRoutes(app);
 await app.ready();

 const ts = now();
 const bigRes = 'Z'.repeat(1200);
 const bigUsage = JSON.stringify({total: {input_tokens: 1000, output_tokens: 500}, contextTokens: 1500});
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,usage,created,updated) VALUES('t_trim','private','Trim test','full prompt','complete','work','{}',?,?,?,?)")
  .run(bigRes, bigUsage, ts, ts);

 const st = await app.inject({method: 'GET', url: '/api/state'});
 assert.equal(st.statusCode, 200);
 const body = st.json();
 const row = body.tasks.find(t => t.id === 't_trim');
 assert.ok(row);
 assert.equal(row.result.length, 300);
 assert.equal(row.usage, null);

 const detail = await app.inject({method: 'GET', url: '/api/tasks/t_trim'});
 assert.equal(detail.statusCode, 200);
 const full = detail.json();
 assert.equal(full.result.length, 1200);
 assert.equal(full.usage, bigUsage);
 assert.equal(full.prompt, 'full prompt');

 await app.close();
});

test('4-role routing, isolated listen sessions, and [转交] escalation to work', async () => {
 assert.deepEqual([...ROLES], ['work', 'listen', 'light', 'cli']);
 assert.equal(taskRole({mode: 'qa'}, {implicit: true, ambient: true}, 's1'), 'listen');
 assert.equal(taskRole({mode: 'qa'}, {implicit: true}, 's1'), 'listen');
 assert.equal(taskRole({mode: 'distill'}, {}, 's1'), 'light');
 assert.equal(taskRole({mode: 'work'}, {background: true}, 's1'), 'light');
 assert.equal(taskRole({mode: 'work'}, {cli: true, cliUser: 'friend1'}, 's1'), 'cli');
 assert.equal(taskRole({mode: 'work'}, {cli: true, cliUser: 'owner'}, 's1'), 'work');
 assert.equal(taskRole({mode: 'qa'}, {isOwner: false, chatId: 'oc_1'}, 's1'), 'work');
 assert.equal(taskRole({mode: 'work'}, {implicit: true, escalated: true}, 's1'), 'work');

 // Overheard rounds get an isolated listen-* session key (never collide with main chat session)
 const mainKey = sessionKeyFor('c1', {platform: 'feishu', appId: 'a1', chatId: 'oc_esc', isPrivate: false}, 'task-main-1234');
 const listenKey = sessionKeyFor('c1', {platform: 'feishu', appId: 'a1', chatId: 'oc_esc', isPrivate: false, implicit: true}, 'task-listen-5678');
 assert.ok(listenKey.startsWith('listen-'));
 assert.notEqual(listenKey, mainKey);

 // [转交] selects the work model without turning an observation into a write grant.
 const broker = Fastify();
 lifecycleRoutes(broker);
 await broker.ready();
 const ts = now();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,executor,session_key) VALUES('t_esc_src','c1','旁听：help','need help','running','qa',?,?,?,'antigravity',?)")
  .run(JSON.stringify({platform: 'feishu', appId: 'a1', chatId: 'oc_esc', isPrivate: false, isOwner: false, senderType: 'user', senderId: 'u_mem', implicit: true, ambient: true}), ts, ts, listenKey);
 const tok = makeWorkerToken('t_esc_src', 'c1');
 const res = await broker.inject({method: 'POST', url: '/result', headers: {authorization: `Bearer ${tok}`}, payload: {text: '[转交]'}});
 assert.equal(res.statusCode, 200);
 await new Promise(r => setTimeout(r, 40));
 const esc = db.prepare("SELECT * FROM tasks WHERE title LIKE '旁听转交：%' ORDER BY created DESC LIMIT 1").get();
 assert.ok(esc);
 assert.equal(esc.mode, 'qa');
 assert.equal(esc.session_key, mainKey);
 const eo = JSON.parse(esc.origin);
 assert.equal(eo.escalated, true);
 assert.equal(eo.implicit, true);
 assert.equal(eo.ambient, true);
 assert.ok(!eo.delegated);
 assert.equal(taskRole(esc, eo, esc.session_key), 'work');
 const {taskAuthority, requestSource, can} = await import('../core/access/index.ts');
 assert.equal(requestSource(esc), 'overheard');
 assert.equal(taskAuthority(esc), 'read');
 assert.ok(can(esc, 'tool.write'));
 await broker.close();
});
