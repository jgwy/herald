import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import test, {after} from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'herald-emergency-stop-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale: 'zh-CN'});
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 7));

const {db, now} = await import('../core/store.ts');
const {ownerCommand, onStopTask, isEmergencyStopCommand} = await import('../core/conversation/collab.ts');
const {receive} = await import('../core/conversation/inbound/routing.ts');
const {flushInbound} = await import('../core/conversation/inbound/admission.ts');
const {requireApproval} = await import('../core/access/approvals.ts');

after(async () => {
 onStopTask(null);
 await flushInbound().catch(() => {});
 db.close();
 rmSync(root, {recursive: true, force: true});
});

function insertTask({
 space = 'private',
 title = '测试任务',
 status = 'running',
 chatId = 'chat-a',
 appId = 'app-1',
 threadId = null,
 nextWake = null,
} = {}) {
 const id = randomUUID();
 const ts = now();
 const origin = JSON.stringify({platform: 'feishu', appId, chatId, threadId, isPrivate: false});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,attempts,next_wake)
  VALUES(?,?,?,?,?,'work',?,?,?,1,?)`).run(id, space, title, title, status, origin, ts, ts, nextWake);
 return id;
}

function insertToken(taskId) {
 const tok = 'tok-' + randomUUID();
 db.prepare('INSERT INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)')
  .run(tok, taskId, 'private', Date.now() + 3600_000);
 return tok;
}

function insertOutbox({taskId = null, chatId = 'chat-a', appId = 'app-1', kind = 'message', body = 'hello', notBefore = null} = {}) {
 const id = randomUUID();
 const origin = JSON.stringify({platform: 'feishu', appId, chatId, isPrivate: false});
 db.prepare(`INSERT INTO outbox(id,task_id,origin,body,status,kind,created,not_before)
  VALUES(?,?,?,?,'pending',?,?,?)`).run(id, taskId, origin, body, kind, now(), notBefore);
 return id;
}

test('isEmergencyStopCommand recognizes Chinese/English variants with or without @mention', () => {
 assert.equal(isEmergencyStopCommand('/stop'), true);
 assert.equal(isEmergencyStopCommand('/STOP all'), true);
 assert.equal(isEmergencyStopCommand('/停'), true);
 assert.equal(isEmergencyStopCommand('/急停 全部'), true);
 assert.equal(isEmergencyStopCommand('/停止 导出'), true);
 assert.equal(isEmergencyStopCommand('@Bot /stop'), true);
 assert.equal(isEmergencyStopCommand('<at user_id="ou_bot">Bot</at> /停 全部含定时'), true);
 assert.equal(isEmergencyStopCommand('停一下'), false);
 assert.equal(isEmergencyStopCommand('/status'), false);
});

test('/stop cuts tokens, pending outbox, task_notices, op_approvals, and invokes stopTask hook without leaking hex IDs', async () => {
 const hooked = [];
 onStopTask((id, from) => { hooked.push({id, from}); });

 const tChat = insertTask({title: '向群里发送公告', status: 'running', chatId: 'chat-stop-1'});
 const tQueued = insertTask({title: '导出汇总报表', status: 'queued', chatId: 'chat-stop-1'});
 const tOther = insertTask({title: '其他群的正常任务', status: 'running', chatId: 'chat-other'});

 insertToken(tChat);
 insertToken(tOther);
 const obTask = insertOutbox({taskId: tChat, chatId: 'chat-stop-1', body: '准备群发'});
 const obDelayed = insertOutbox({
  taskId: null,
  chatId: 'chat-stop-1',
  kind: 'message',
  body: '定时延迟消息',
  notBefore: new Date(Date.now() + 60_000).toISOString(),
 });
 const obOther = insertOutbox({taskId: tOther, chatId: 'chat-other', body: '不要误伤'});

 db.prepare('INSERT INTO task_notices(task_id,from_task,text,created) VALUES(?,NULL,?,?)')
  .run(tChat, '补充说明', now());
 const forwarded = db.prepare('INSERT INTO task_notices(task_id,from_task,text,created,delivered) VALUES(?,?,?,?,?)');
 forwarded.run(tOther,tChat,'pending handoff',now(),null);
 forwarded.run(tOther,tChat,'past handoff',now(),now());

 const taskRow = db.prepare('SELECT * FROM tasks WHERE id=?').get(tChat);
 await assert.rejects(requireApproval(taskRow, 'publish', 'post', '群发公告', 0), {statusCode: 409});

 const reply = ownerCommand('/stop', {
  space: 'private',
  origin: {platform: 'feishu', appId: 'app-1', chatId: 'chat-stop-1', isPrivate: false},
  sessionBase: 's1',
 });

 assert.ok(reply);
 assert.match(reply, /已急停 2 个任务/);
 assert.match(reply, /向群里发送公告/);
 assert.match(reply, /导出汇总报表/);
 assert.match(reply, /已拦截 2 条待发送消息/);
 // No internal hex task IDs in user-facing reply.
 assert.doesNotMatch(reply, new RegExp(tChat.slice(0, 8), 'i'));
 assert.doesNotMatch(reply, new RegExp(tQueued.slice(0, 8), 'i'));

 // Target chat tasks stopped; other chat untouched.
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tChat).status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tQueued).status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tOther).status, 'running');

 // Worker token revoked for stopped task; kept for other chat.
 assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get(tChat).n, 0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get(tOther).n, 1);

 // Pending outbox messages intercepted for stopped chat; other chat still pending.
 assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(obTask).status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(obDelayed).status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(obOther).status, 'pending');

 // Queued task_notices cleared and pending op_approval closed by SQLite trigger.
 assert.equal(db.prepare('SELECT COUNT(*) n FROM task_notices WHERE task_id=?').get(tChat).n, 0);
 assert.deepEqual(db.prepare('SELECT text FROM task_notices WHERE task_id=?').all(tOther).map(row=>row.text),['past handoff']);
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE task_id=?').get(tChat).status, 'closed');

 // Async stopTask hook invoked for both stopped tasks.
 assert.deepEqual(
  hooked.map(x => x.id).sort(),
  [tChat, tQueued].sort(),
 );

 // Cleanup other task so later tests have a clean slate.
 db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(tOther);
 db.prepare("UPDATE outbox SET status='sent' WHERE id=?").run(obOther);
});

test('bare /stop in a group works for owner without @mention, cancels buffered burst, and ignores non-owner', async () => {
 const hooked = [];
 onStopTask((id, from) => { hooked.push({id, from}); });

 const chatId = 'group-fast-stop';
 const appId = 'app-group';
 const ownerId = 'ou_owner_1';
 const memberId = 'ou_member_2';
 const selfId = 'ou_bot_self';
 const config = {appId, ownerId, enabled: true};
 const reactions = [];
 const channel = {
  id: 'feishu',
  label: 'Feishu',
  appName: 'Feishu',
  react: async (_c, messageId, emoji) => { reactions.push({messageId, emoji}); },
 };

 const tActive = insertTask({title: '群内发送长文档', status: 'running', chatId, appId});
 insertToken(tActive);

 // Non-owner sends bare /stop in group: must NOT stop anything!
 await receive(channel, 'private', config, {
  messageId: 'm-non-owner-1',
  source: 'feishu',
  chatId,
  senderId: memberId,
  senderName: 'Member',
  senderType: 'user',
  text: '/stop',
  isPrivate: false,
  mentions: [],
  replyTo: null,
  threadId: null,
  created: now(),
 }, {self: selfId});

 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tActive).status, 'running');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get(tActive).n, 1);

 // Owner sends a normal command that sits in the 5-second burst buffer (not yet created as a task).
 await receive(channel, 'private', config, {
  messageId: 'm-owner-burst-1',
  source: 'feishu',
  chatId,
  senderId: ownerId,
  senderName: 'Owner',
  senderType: 'user',
  text: '@Bot 帮我把这份草稿群发出去',
  isPrivate: false,
  mentions: [selfId],
  replyTo: null,
  threadId: null,
  created: now(),
 }, {self: selfId});

 // Immediately (within <10ms), owner sends bare /停 WITHOUT @-mention!
 const t0 = Date.now();
 await receive(channel, 'private', config, {
  messageId: 'm-owner-stop-1',
  source: 'feishu',
  chatId,
  senderId: ownerId,
  senderName: 'Owner',
  senderType: 'user',
  text: '/停',
  isPrivate: false,
  mentions: [],
  replyTo: null,
  threadId: null,
  created: now(),
 }, {self: selfId});
 const elapsed = Date.now() - t0;

 assert.ok(elapsed < 1000, `expected sub-second response, got ${elapsed}ms`);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tActive).status, 'cancelled');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get(tActive).n, 0);
 assert.equal(hooked.some(h => h.id === tActive), true);

 // Verify buffered burst message was cancelled before creating any task.
 const burstRow = db.prepare('SELECT handled,task_id FROM chat_messages WHERE message_id=?').get('m-owner-burst-1');
 assert.equal(burstRow.handled, 'cancelled');
 assert.equal(burstRow.task_id, null);

 // Verify immediate notice was enqueued in outbox for the owner's /停.
 const notice = db.prepare("SELECT body FROM outbox WHERE kind='notice' AND json_extract(origin,'$.chatId')=? ORDER BY rowid DESC LIMIT 1").get(chatId);
 assert.ok(notice);
 assert.match(notice.body, /已急停 1 个任务/);
 assert.match(notice.body, /群内发送长文档/);
 assert.match(notice.body, /已取消 1 条尚未建单的待发指令/);

 // Flush inbound should NOT spawn the cancelled burst message.
 const countBefore = db.prepare("SELECT COUNT(*) n FROM tasks WHERE title LIKE '%草稿群发%'").get().n;
 await flushInbound();
 const countAfter = db.prepare("SELECT COUNT(*) n FROM tasks WHERE title LIKE '%草稿群发%'").get().n;
 assert.equal(countBefore, 0);
 assert.equal(countAfter, 0);
});

test('/stop all, /stop all --scheduled, and /stop <keyword> honor exact scopes', () => {
 const hooked = [];
 onStopTask((id, from) => { hooked.push({id, from}); });

 const tRun = insertTask({title: '日报汇总', status: 'running', chatId: 'c1'});
 const tQ = insertTask({title: '发送邮件草稿', status: 'queued', chatId: 'c2'});
 const tSched = insertTask({
  title: '每日定时简报',
  status: 'scheduled',
  chatId: 'c3',
  nextWake: new Date(Date.now() + 3600_000).toISOString(),
 });

 // Keyword stop hits only matching task (including scheduled).
 const rKw = ownerCommand('/stop 邮件草稿', {
  space: 'private',
  origin: {platform: 'feishu', appId: 'app-1', chatId: 'c1', isPrivate: true},
  sessionBase: 's2',
 });
 assert.match(rKw, /发送邮件草稿/);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tQ).status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tRun).status, 'running');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tSched).status, 'scheduled');

 // /stop all stops active tasks globally while keeping scheduled tasks alive.
 const rAll = ownerCommand('/停 全部', {
  space: 'private',
  origin: {platform: 'feishu', appId: 'app-1', chatId: 'c9', isPrivate: true},
  sessionBase: 's3',
 });
 assert.match(rAll, /日报汇总/);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tRun).status, 'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tSched).status, 'scheduled');

 // /stop all --scheduled stops scheduled tasks too.
 const rAllSched = ownerCommand('/停 全部含定时', {
  space: 'private',
  origin: {platform: 'feishu', appId: 'app-1', chatId: 'c9', isPrivate: true},
  sessionBase: 's4',
 });
 assert.match(rAllSched, /每日定时简报/);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(tSched).status, 'cancelled');
 assert.equal(hooked.some(h => h.id === tSched && h.from === 'scheduled'), true);
});

test('a stop in an empty topic leaves sibling runs, delayed messages and buffered instructions intact', async()=>{
 const room={platform:'feishu',appId:'app-scope',chatId:'room-scope',isPrivate:false};
 const id=insertTask({...room,threadId:'other',title:'Sibling work'});
 const sibling=insertOutbox({...room,taskId:id});
 const delayed=insertOutbox({...room});
 db.prepare('UPDATE outbox SET origin=? WHERE id IN (?,?)').run(JSON.stringify({...room,threadId:'other'}),sibling,delayed);
 const {burstCollect,cancelPendingInbound}=await import('../core/conversation/inbound/admission.ts');
 const dispatched=[];
 for(const topic of ['target','other']){
  burstCollect(topic,{origin:{...room,threadId:topic},command:topic,link(){},continued:null},async items=>{
   dispatched.push(...items.map(i=>i.command));
  });
 }
 ownerCommand('/stop',{space:'private',origin:{...room,threadId:'target'},sessionBase:'s1',cancelPending:cancelPendingInbound});
 await flushInbound();
 assert.deepEqual(dispatched,['other']);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status,'running');
 assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE id IN (?,?) AND status='pending'").get(sibling,delayed).n,2);
});

test('a global emergency acknowledgement in a group never includes private task titles or cancels scheduled deliveries',()=>{
 const privateTask=insertTask({title:'Do not share my private report',chatId:'dm-other'});
 const scheduled=insertTask({title:'Recurring report',chatId:'elsewhere',status:'scheduled',nextWake:new Date(Date.now()+3600000).toISOString()});
 const delivery=insertOutbox({taskId:scheduled,chatId:'elsewhere',notBefore:new Date(Date.now()+15000).toISOString()});
 const reply=ownerCommand('/stop all',{space:'private',origin:{platform:'feishu',appId:'app-1',chatId:'public-room',isPrivate:false},sessionBase:'s1'});
 assert.doesNotMatch(reply,/private report/);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(privateTask).status,'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(scheduled).status,'scheduled');
 assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(delivery).status,'pending');
});

test('a global stop in a workspace DM cancels every run but shows titles only from its workspace',async()=>{
 for(const space of ['org-a','org-b']){
  db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,space,now());
 }
 const ids=[
  insertTask({space:'org-a',appId:'app-a',chatId:'room-a',title:'Local order'}),
  insertTask({space:'org-b',appId:'app-b',chatId:'room-b',title:'Unrelated order'}),
  insertTask({space:'private',chatId:'supervisor-dm',title:'Personal plan'}),
 ];
 await receive({id:'feishu',label:'Feishu',appName:'Feishu'},'org-a',{appId:'app-a',ownerId:'owner'},{
  messageId:'workspace-stop',source:'event',chatId:'workspace-dm',senderId:'owner',senderName:'owner',senderType:'user',
  text:'/stop all',mentions:[],created:now(),isPrivate:true,
 },{self:'self'});
 const reply=db.prepare("SELECT body FROM outbox WHERE kind='notice' AND json_extract(origin,'$.chatId')='workspace-dm'").get().body;
 assert.match(reply,/Local order/);
 assert.doesNotMatch(reply,/Unrelated order|Personal plan/);
 for(const id of ids)assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status,'cancelled');
});

test('a bare keyword in a group cannot select work in a different conversation',()=>{
 const here=insertTask({title:'Update spreadsheet',chatId:'group-a'});
 const elsewhere=insertTask({title:'Update private spreadsheet',chatId:'group-b'});
 const reply=ownerCommand('/stop spreadsheet',{space:'private',origin:{platform:'feishu',appId:'app-1',chatId:'group-a',isPrivate:false},sessionBase:'s1'});
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(here).status,'cancelled');
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(elsewhere).status,'running');
 assert.doesNotMatch(reply,/private spreadsheet/);
});

test('a stop command addressed only to another bot does not interrupt this bot',async()=>{
 const id=insertTask({title:'Local work',chatId:'only-other'});
 await receive({id:'feishu',label:'Feishu',appName:'Feishu'},'private',{appId:'app-1',ownerId:'owner'},{
  messageId:'other-bot-stop',source:'event',chatId:'only-other',senderId:'owner',senderName:'owner',senderType:'user',
  text:'@Other /stop',mentions:['other'],created:now(),isPrivate:false,
 },{self:'self'});
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status,'running');
});
