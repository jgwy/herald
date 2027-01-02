import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import test, {after} from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'herald-dashboard-notice-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale: 'zh-CN'});
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 9));

const {db, event, now, saveCredential, setSetting} = await import('../core/store.ts');
const {addChannel} = await import('../core/channel.ts');
const {SETTINGS} = await import('../core/broker/desk-settings.ts');
const {sendMessage} = await import('../core/api/chat/messages.ts');
const {submitWebTask} = await import('../core/team/tasks.ts');
const {clearWebDebounce} = await import('../core/api/chat-coalesce.ts');

addChannel({id: 'feishu', label: 'Feishu', appName: 'Feishu', config: {save: 'bot'}});

after(async () => {
 await new Promise(r => setTimeout(r, 30));
 db.close();
 rmSync(root, {recursive: true, force: true});
});

// Configure a supervisor bot so handleOwnerAlert queues outbox notices when not suppressed.
saveCredential('private', 'feishu', {
 enabled: true,
 appId: 'cli_sup_1',
 appSecret: 'sec_1',
 ownerId: 'ou_owner',
 privateChatId: 'oc_owner_dm',
});
setSetting('supervisor', {spaceId: 'private', kind: 'feishu', appId: 'cli_sup_1'});

function insertDashboardTask(origin, title = 'Dashboard 任务') {
 const id = randomUUID();
 const ts = now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,attempts)
  VALUES(?,'private',?,?,'running','work',?,?,?,1)`).run(id, title, title, JSON.stringify({platform: 'dashboard', ...origin}), ts, ts);
 return id;
}

function noticeCount(taskId) {
 return db.prepare("SELECT COUNT(*) n FROM outbox WHERE task_id=? AND kind='notice'").get(taskId).n;
}

test('dashboard complete notice: default on, suppressed by silent/background/internal or global preference, blocked always alerts', () => {
 setSetting('preferences', {briefTime: '20:00'});
 assert.equal(SETTINGS['preferences.dashboardCompleteNotice'].get(), true);

 const normal = insertDashboardTask({isOwner: true}, '普通看板任务');
 event('complete', '任务已完成', 'private', normal);
 assert.equal(noticeCount(normal), 1);

 const silent = insertDashboardTask({isOwner: true, silent: true}, '静默接口任务');
 event('complete', '任务已完成', 'private', silent);
 assert.equal(noticeCount(silent), 0);
 // Blocked alerts must still be delivered even for silent tasks.
 event('blocked', '任务需要处理', 'private', silent);
 assert.equal(noticeCount(silent), 1);

 const bg = insertDashboardTask({background: true, internal: 'rule-tidy'}, '整理长期规则');
 event('complete', '任务已完成', 'private', bg);
 assert.equal(noticeCount(bg), 0);
 event('blocked', '执行器退出，任务记录已保留', 'private', bg);
 assert.equal(noticeCount(bg), 1);

 // Global preference disables dashboard complete notices without suppressing blocked alerts.
 SETTINGS['preferences.dashboardCompleteNotice'].set(false);
 assert.equal(SETTINGS['preferences.dashboardCompleteNotice'].get(), false);

 const afterOff = insertDashboardTask({isOwner: true}, '关闭提醒后的看板任务');
 event('complete', '任务已完成', 'private', afterOff);
 assert.equal(noticeCount(afterOff), 0);
 event('blocked', '关闭提醒后仍需处理的问题', 'private', afterOff);
 assert.equal(noticeCount(afterOff), 1);

 // Restore default.
 SETTINGS['preferences.dashboardCompleteNotice'].set(true);
});

test('POST /api/tasks and Web chat sendMessage accept silent:true only for owner', async () => {
 const allSpaceIds = db.prepare('SELECT id FROM spaces').all().map(r => String(r.id));
 const ownerActor = {userId: 'owner', role: 'owner', isOwner: true, displayName: 'Owner', spaces: allSpaceIds};
 const memberActor = {userId: 'u_admin', role: 'admin', isOwner: false, displayName: 'Admin', spaces: ['private']};

 const created = await submitWebTask(ownerActor, {
  spaceId: 'private',
  title: '自动化批量任务',
  prompt: '执行检查',
  silent: true,
 });
 const taskOrigin = JSON.parse(db.prepare('SELECT origin FROM tasks WHERE id=?').get(created.id).origin);
 assert.equal(taskOrigin.platform, 'dashboard');
 assert.equal(taskOrigin.silent, true);

 const chatRes = await sendMessage(ownerActor, 'main', {
  spaceId: 'private',
  text: '同步跑一条静默测试',
  silent: true,
 });
 clearWebDebounce(chatRes.taskId);
 const chatOrigin = JSON.parse(db.prepare('SELECT origin FROM tasks WHERE id=?').get(chatRes.taskId).origin);
 assert.equal(chatOrigin.platform, 'dashboard');
 assert.equal(chatOrigin.silent, true);

 const memberRes = await submitWebTask(memberActor, {
  spaceId: 'private',
  title: '成员任务',
  prompt: '测试',
  silent: true,
 });
 const memberOrigin = JSON.parse(db.prepare('SELECT origin FROM tasks WHERE id=?').get(memberRes.id).origin);
 assert.equal(memberOrigin.platform, 'web');
 assert.equal(memberOrigin.silent, undefined);
});


test('only owner preferences can mute completions, without resetting other fields',async t=>{
 const {default:fastify}=await import('fastify');
 const {setActor}=await import('../core/auth/guard.ts');
 const {collabRoutes}=await import('../core/api/collab.ts');
 const {getSetting}=await import('../core/store.ts');
 const app=fastify();
 t.after(()=>app.close());
 app.addHook('onRequest',async req=>{
  const role=req.headers.role;
  setActor(req,{role,userId:role,displayName:role,isOwner:role==='owner',spaces:['private']});
 });
 collabRoutes(app);
 const put=(role,payload)=>app.inject({method:'PUT',url:'/api/preferences',headers:{role},payload});
 setSetting('preferences',{briefTime:'17:30'});
 for(const role of ['admin','member']){
  assert.equal((await put(role,{dashboardCompleteNotice:false,briefTime:'16:30'})).statusCode,403);
  assert.deepEqual(getSetting('preferences'),{briefTime:'17:30'});
 }
 assert.equal((await put('owner',{dashboardCompleteNotice:false})).statusCode,200);
 assert.deepEqual(getSetting('preferences'),{briefTime:'17:30',dashboardCompleteNotice:false});
 const job=insertDashboardTask({silent:true});
 event('complete','Task completed.','private',job);
 event('question','A task is waiting for your answer.','private',job);
 assert.equal(noticeCount(job),1);
 assert.equal((await put('admin',{briefTime:'16:30'})).statusCode,200);
 assert.deepEqual(getSetting('preferences'),{briefTime:'16:30',dashboardCompleteNotice:false});
});
