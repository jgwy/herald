import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {randomBytes, randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as nextTick} from 'node:timers/promises';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'chat-continuation-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}});
const {db, now, hash, sessionGeneration, saveCredential, rotateSession} = await import('../core/store.ts');
const {addChannel} = await import('../core/channel.ts');
const {taskVisibility} = await import('../core/auth/guard.ts');
const {webTaskVisible} = await import('../core/auth/web-task.ts');
const {recordEpisode,memoryDirFor} = await import('../core/knowledge/memory.ts');
const {receive, flushInbound} = await import('../core/conversation/inbound.ts');
const {sessionBase, sessionKeyFor, record} = await import('../core/conversation/chats.ts');
const {buildPrompt,noticeSiblings, takeNotices, orphanNotices, warmSessions} = await import('../core/conversation/conversation.ts');
const {taskAuthority} = await import('../core/access/authority.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {messagesRoutes} = await import('../core/broker/routes/messages.ts');
const broker = fastify();
lifecycleRoutes(broker);
messagesRoutes(broker);
const channel = {id:'chat', label:'Chat', appName:'Chat'};
const config = {appId:'app', ownerId:'owner'};
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('org','Org','company',?)").run(now());
const task = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const origin = t => JSON.parse(t.origin);

after(async () => {
 await broker.close();
 db.close();
 rmSync(root, {recursive: true, force:true});
});

// Exercise the normal channel, burst buffer and task store. Keep the dispatcher quiescent
// while simulating a worker; no harness or real chat is connected.
function offline(fn) {
 return quiescent(async () => {
  try { await fn(); }
  finally { await nextTick(); }
 });
}
function message(chatId, senderId, text, patch = {}) {
 return {chatId, senderId, senderType:'user', senderName:senderId, messageId:randomUUID(),
  text, source:'event', isPrivate:false, mentions:['bot'], created:now(), ...patch};
}
async function inbound(...args) {
 const m = message(...args);
 await receive(channel, 'org', config, m, {self:'bot'});
 await flushInbound();
 const row = db.prepare('SELECT task_id FROM chat_messages WHERE message_id=?').get(m.messageId);
 assert.ok(row?.task_id, 'inbound task was not linked');
 return task(row.task_id);
}
function sent(t, dest = origin(t), kind = 'message') {
 const messageId = randomUUID();
 db.prepare(`INSERT INTO outbox(id,task_id,origin,body,created,kind,ref,status,platform_message_id)
  VALUES(?,?,?,'reply',?,?,?,'sent',?)`).run(randomUUID(),t.id,JSON.stringify(dest),now(),kind,t.id,messageId);
 return messageId;
}
function run(t) {
 const token = randomBytes(32).toString('hex');
 db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(t.id);
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(token),t.id,'org',Date.now()+60000);
 return (url,payload) => broker.inject({method:'POST',url,headers:{authorization:'Bearer '+token},payload});
}

test('a quoted reply cannot join or notify a different sender’s running task', () => offline(async () => {
 const original = await inbound('channel-a','owner','please produce a report');
 run(original);
 const replyTo = sent(original);
 const different = await inbound('channel-a','alice','继续整理结果',{replyTo});
 assert.notEqual(different.id,original.id);
 assert.equal(taskAuthority(different),'delegated');
 noticeSiblings(different,origin(different));
 assert.equal(takeNotices(original.id),null);
 const own = await inbound('channel-a','owner','just an addition',{replyTo});
 assert.equal(own.id,original.id);
 assert.match(takeNotices(own.id),/just an addition/);
 assert.equal(takeNotices(own.id),null);

 const aliceWorker = run(different);
 assert.equal((await aliceWorker('/transfer',{task:original.id})).statusCode,404);
 const aliceReply = sent(different);
 const same = await inbound('channel-a','alice','another addition',{replyTo:aliceReply});
 assert.equal(same.id,different.id);
 assert.match(takeNotices(same.id),/another addition/);
 const bob = await inbound('channel-a','bob','继续工作',{replyTo:aliceReply});
 assert.notEqual(bob.id,different.id);
 noticeSiblings(bob,origin(bob));
 assert.equal(takeNotices(original.id),null);
 assert.equal(takeNotices(different.id),null);
}));

test('a listening turn cannot rotate the main chat, become its warm session, or receive a direct continuation', () => offline(async () => {
 const initial = await inbound('channel-b','alice','I heard Helper knows about releases',{mentions:[]});
 assert.match(initial.session_key,/^listen-/);
 const worker = run(initial);
 const base = sessionBase('org',{...origin(initial),implicit:false});
 const replyTo = sent(initial);
 const res = await worker('/result',{text:'[静默]',usage:{contextTokens:900000}});
 assert.equal(res.statusCode,200);
 assert.equal(sessionGeneration(base),0);
 const direct = await inbound('channel-b','alice','tell me more',{replyTo,mentions:[]});
 assert.equal(direct.session_key,base);
 assert.deepEqual(warmSessions(direct,origin(direct)),[]);
 assert.equal((await run(direct)('/transfer',{task:initial.id})).statusCode,404);

 record('org','app',message('channel-b','bot','reply',{messageId:replyTo,threadId:'topic'}),'bot','owner');
 const threaded = await inbound('channel-b','alice','continue the topic',{threadId:'topic',replyTo,mentions:[]});
 assert.equal(threaded.session_key,sessionBase('org',origin(threaded)));
 assert.equal(sessionKeyFor('org',origin(threaded),'default'),threaded.session_key);
}));

test('escalated listening and fresh digest sessions leave the chat generation intact', () => offline(async () => {
 const initial = await inbound('channel-d','alice','I heard Helper can comment on this',{mentions:[]});
 const res = await run(initial)('/result',{text:'[转交]'});
 assert.equal(res.statusCode,200);
 const escalated = db.prepare("SELECT * FROM tasks WHERE json_extract(origin,'$.escalated')=1 AND space_id='org'").get();
 const base = sessionBase('org',origin(escalated));
 assert.equal(escalated.session_key,base);
 assert.equal(taskAuthority(escalated),'read');
 const oversized = {text:'[静默]',usage:{contextTokens:900000}};
 assert.equal((await run(escalated)('/result',oversized)).statusCode,200);
 assert.equal(sessionGeneration(base),0);
 const digest = await inbound('channel-d','alice','normal message');
 db.prepare("UPDATE tasks SET mode='distill',session_key='distill-lite-test',origin=? WHERE id=?")
  .run(JSON.stringify({...origin(digest),distillLite:true}),digest.id);
 assert.equal((await run(digest)('/result',oversized)).statusCode,200);
 assert.equal(sessionGeneration(base),0);
 const regular = await inbound('channel-d','alice','another normal message');
 sent(regular);
 assert.equal((await run(regular)('/result',oversized)).statusCode,200);
 assert.equal(sessionGeneration(base),1);
}));

test('answering a question preserves the original scope and cannot confer a fresh grant', () => offline(async () => {
 const dm = {platform:'chat',appId:'app',ownerDM:true,openId:'owner',isPrivate:true,chatId:null};
 for (const granted of [false,true]) {
  const t = await inbound('questions-'+granted,'alice','prepare the weekly summary');
  run(t);
  if (granted) db.prepare("UPDATE tasks SET origin=? WHERE id=?").run(JSON.stringify({
   ...origin(t),delegated:false,ownerApproved:true,approvedBy:'owner',
  }),t.id);
  const replyTo = sent(t, dm, 'question');
  const answered = await inbound('dm','owner','use December',{replyTo,isPrivate:true,mentions:[]});
  assert.equal(origin(answered).answeredByOwner,true);
  assert.equal(taskAuthority(answered),granted?'approved':'delegated');
  assert.equal(!!origin(answered).ownerApproved,granted);
  assert.notEqual(answered.session_key,t.session_key);
  assert.equal(origin(task(t.id)).ownerAnswerNext,answered.id);
  assert.equal(db.prepare('SELECT answer FROM questions WHERE task_id=?').get(t.id).answer,'use December');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE text='use December'").get().n,0);
  assert.doesNotMatch(JSON.stringify(answered),/use December/);
  assert.match(buildPrompt(answered),/use December/);
  assert.doesNotMatch(buildPrompt(task(t.id)),/use December/);
  for(const role of ['admin','member']){
   const v=taskVisibility({role,spaces:['org'],userId:'alice',isOwner:false});
   assert.equal(db.prepare('SELECT 1 FROM tasks WHERE id=? AND '+v.sql).get(answered.id,...v.params),undefined);
  }
  assert.equal(webTaskVisible(t,answered.id),false);
  assert.equal(memoryDirFor(answered),null);
  const send=run(answered);
  assert.equal((await send('/send',{text:'the owner says use December'})).statusCode,400);
  assert.equal((await send('/send',{text:'The weekly summary is ready.'})).statusCode,200);
  await receive(channel,'org',config,message('dm','owner','second reply',{replyTo,isPrivate:true,mentions:[]}),{self:'bot'});
  assert.equal(db.prepare('SELECT COUNT(*) n FROM questions WHERE task_id=?').get(t.id).n,1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.ownerAnswerSource')=?").get(t.id).n,1);
  db.prepare("UPDATE tasks SET status='complete',result='use December' WHERE id=?").run(answered.id);
  recordEpisode(answered.id);
  assert.equal(db.prepare('SELECT 1 FROM episodes WHERE task_id=?').get(answered.id),undefined);
  if (!granted) continue;
  run(answered);
  const follow = await inbound('questions-'+granted,'alice','继续补充新的内容',{replyTo:sent(answered)});
  assert.notEqual(follow.id,answered.id);
  assert.equal(taskAuthority(follow),'delegated');
  noticeSiblings(follow,origin(follow));
  assert.equal(takeNotices(answered.id),null);
 }
}));

test('asking a second private question preserves the first turn’s answer, retry and outbound guard', () => offline(async () => {
 const dm={platform:'chat',appId:'app',ownerDM:true,openId:'owner',isPrivate:true,chatId:null};
 for(const granted of [false,true]){
  const t=await inbound('nested-'+granted,'alice','prepare the monthly summary');
  if(granted)db.prepare('UPDATE tasks SET origin=? WHERE id=?').run(JSON.stringify({
   ...origin(t),delegated:false,ownerApproved:true,approvedBy:'owner',
  }),t.id);
  run(t);
  const answer=(source,text)=>inbound('dm','owner',text,{replyTo:sent(source,dm,'question'),isPrivate:true,mentions:[]});
  const first=await answer(t,'first private choice');
  const send=run(first);
  const second=await answer(first,'second private choice');
  const retry=task(first.id);
  assert.equal(origin(retry).ownerAnswerTurn,first.id);
  assert.equal(origin(retry).ownerAnswerNext,second.id);
  assert.equal(origin(second).ownerAnswerTurn,second.id);
  assert.equal(origin(second).ownerAnswerNext,undefined);
  assert.equal(taskAuthority(retry),granted?'approved':'delegated');
  assert.equal(taskAuthority(second),taskAuthority(retry));
  const prompt=buildPrompt({...retry,attempts:2});
  assert.match(prompt,/first private choice/);
  assert.doesNotMatch(prompt,/second private choice/);
  assert.match(buildPrompt(second),/second private choice/);
  assert.doesNotMatch(buildPrompt(second),/first private choice/);
  assert.equal((await send('/send',{text:'Here is the first private choice'})).statusCode,400);
  assert.equal((await run(second)('/send',{text:'Here is the second private choice'})).statusCode,400);
 }
}));

test('cancelled and paused requests stay stopped, a normal personal question continues privately', () => offline(async () => {
 for(const status of ['cancelled','paused','complete']){
  const t=await inbound('personal-'+status,'owner','please prepare the report',{isPrivate:true});
  db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status,t.id);
  const replyTo=sent(t,origin(t),'question');
  const m=message('personal-'+status,'owner','today only',{replyTo,isPrivate:true,mentions:[]});
  await receive(channel,'org',config,m,{self:'bot'});
  const id=db.prepare('SELECT task_id FROM chat_messages WHERE message_id=?').get(m.messageId).task_id;
  if(status!=='complete'){
   assert.equal(id,null);
   assert.equal(task(t.id).status,status);
   continue;
  }
  assert.equal(task(id).session_key,t.session_key);
  assert.match(buildPrompt(task(id)),/today only/);
 }
}));

test('quoted or threaded replies never restore sealed or rotated generations or an operation grant', () => offline(async () => {
 const first=await inbound('rotate','alice','first request');
 const prior=sent(first);
 const base=sessionBase('org',origin(first));
 rotateSession(base);
 const second=await inbound('rotate','alice','follow-up',{replyTo:prior});
 assert.equal(second.session_key,base+'-g1');
 const secondQuote=sent(second);
 db.prepare("UPDATE tasks SET status='complete',session_key=?,taint=? WHERE id=?").run(base+'-g1~pabcd','["private"]',second.id);
 record('org','app',message('rotate','bot','reply',{messageId:secondQuote,threadId:'sealed-topic'}),'bot','owner');
 const threaded=await inbound('rotate','alice','keep working',{replyTo:secondQuote,threadId:'sealed-topic'});
 assert.equal(threaded.session_key,sessionBase('org',origin(threaded)));
 const protectedTask=await inbound('one-off','alice','one-time action');
 run(protectedTask);
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.approvedOperation.id','op') WHERE id=?").run(protectedTask.id);
 const follow=await inbound('one-off','alice','继续执行',{replyTo:sent(protectedTask)});
 assert.notEqual(follow.id,protectedTask.id);
 noticeSiblings(follow,origin(follow));
 assert.equal(takeNotices(protectedTask.id),null);
}));

test('cross-chat notices require a delivered message on the exact platform and app', () => offline(async () => {
 addChannel(channel);
 saveCredential('org','chat',{...config,enabled:true});
 const group=await inbound('dest','alice','start this work');
 run(group);
 db.prepare("UPDATE chats SET member=1 WHERE chat_id='dest' AND app_id='app'").run();
 const others=[];
 for(const patch of [{platform:'other'},{appId:'other'}]){
  const t=await inbound('dest','alice','unrelated work');
  db.prepare("UPDATE tasks SET origin=?,status='running' WHERE id=?").run(JSON.stringify({...origin(t),...patch}),t.id);
  others.push(t);
 }
 const source=await inbound('sender','owner','please inform the team');
 const send=run(source);
 for(const [kind,member] of [['group',0],['p2p',1]]){
  db.prepare("UPDATE chats SET kind=?,member=? WHERE chat_id='dest' AND app_id='app'").run(kind,member);
  assert.equal((await send('/send',{chatId:'dest',text:'This should not leave the task.'})).statusCode,404);
 }
 db.prepare("UPDATE chats SET kind='group',member=1 WHERE chat_id='dest' AND app_id='app'").run();
 const res=await send('/send',{chatId:'dest',text:'The project has been completed.'});
 assert.equal(res.statusCode,200);
 const legacy='【来自其他会话的同步】old public body';
 db.prepare('INSERT INTO task_notices(task_id,from_task,text,created) VALUES(?,?,?,?)').run(group.id,source.id,legacy,now());
 assert.equal(takeNotices(group.id),null);
 db.prepare("UPDATE outbox SET status='sent' WHERE id=?").run(res.json().id);
 const notice=takeNotices(group.id);
 assert.match(notice,/project has been completed/);
 assert.doesNotMatch(notice,/old public body/);
 for(const t of others){
  assert.equal(db.prepare('SELECT 1 FROM task_notices WHERE task_id=?').get(t.id),undefined);
 }
}));

test('pre-upgrade notices cannot redirect work or a private prompt on redelivery', () => offline(async () => {
 const t = await inbound('channel-c','owner','owner-only request');
 const other = await inbound('channel-c','alice','unrelated question');
 const insert = db.prepare('INSERT INTO task_notices(task_id,from_task,text,created,payload) VALUES(?,?,?,?,?)');
 insert.run(t.id,other.id,'old sibling notice',now(),null);
 insert.run(other.id,t.id,'【来自其他会话的同步】public receipt',now(),null);
 insert.run(t.id,null,'old inline notice',now(),JSON.stringify({
  origin:origin(other),space:'org',mode:'work',prompt:'pending addition',approved:now(),
 }));
 assert.equal(takeNotices(t.id),null);
 orphanNotices({...t,session_key:'old-owner-branch'});
 orphanNotices(other);
 const restored=db.prepare("SELECT * FROM tasks WHERE prompt='pending addition'").get();
 assert.equal(restored.session_key,other.session_key);
 assert.equal(taskAuthority(restored),'delegated');
 assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE prompt LIKE '【补交】%'").get().n,0);
}));

test('tainted handover retires the shared native context and silent retries retain delegation', () => offline(async () => {
 const observation = await inbound('handover-scope','alice','I heard Helper could research this',{mentions:[]});
 await run(observation)('/result',{text:'[转交]'});
 const escalated = db.prepare("SELECT * FROM tasks WHERE json_extract(origin,'$.escalated')=1 AND json_extract(origin,'$.chatId')='handover-scope'").get();
 const base = sessionBase('org',origin(escalated));
 assert.equal(escalated.session_key,base);
 db.prepare("UPDATE tasks SET taint=? WHERE id=?").run(JSON.stringify(['private']),escalated.id);
 assert.equal((await run(escalated)('/result',{text:'[静默]'})).statusCode,200);
 assert.equal(sessionGeneration(base),1);
 const member = await inbound('handover-scope','alice','please prepare a summary');
 assert.notEqual(member.session_key,escalated.session_key);
 db.exec(`CREATE TEMP TRIGGER watch_retry BEFORE UPDATE OF status ON tasks
  WHEN NEW.status='complete' BEGIN SELECT RAISE(ABORT,'transient completion'); END`);
 try {
  assert.equal((await run(member)('/result',{text:'[静默]'})).statusCode,200);
 } finally {db.exec('DROP TRIGGER watch_retry');}
 const retry=task(member.id);
 assert.equal(retry.status,'queued');
 assert.equal(taskAuthority(retry),'delegated');
 assert.doesNotMatch(retry.prompt,/已经批准|已批准/);
 assert.equal((await run(retry)('/result',{text:'[静默]'})).statusCode,200);
 assert.equal(task(member.id).status,'complete');
}));

test('direct progress checks stay with a unique active request and never disclose another sender or thread',()=>offline(async()=>{
 const first=await inbound('progress','alice','prepare the report',{threadId:'topic'});
 run(first);
 db.prepare("UPDATE tasks SET run_started=? WHERE id=?").run(new Date(Date.now()-123000).toISOString(),first.id);
 const m=message('progress','alice','好了吗？',{threadId:'topic'});
 await receive(channel,'org',config,m,{self:'bot'});
 await flushInbound();
 const reply=db.prepare("SELECT * FROM outbox WHERE task_id=? AND kind='progress'").get(first.id);
 assert.match(reply.body,/2 (分钟|min)/);
 assert.equal(JSON.parse(reply.origin).threadId,'topic');
 assert.equal(db.prepare('SELECT handled FROM chat_messages WHERE message_id=?').get(m.messageId).handled,'replied');
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE json_extract(origin,'$.chatId')='progress'").get().n,1);
 const other=await inbound('progress','bob','好了吗？',{threadId:'topic'});
 assert.notEqual(other.id,first.id);
 const second=await inbound('progress','alice','好了吗？',{threadId:'other'});
 assert.notEqual(second.id,first.id);
 const more=await inbound('progress','alice','好了吗？还要改第三页',{threadId:'topic'});
 assert.notEqual(more.id,first.id);
 assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE task_id=? AND kind='progress'").get(first.id).n,1);
}));

test('an owner may call the agent after a comma without making a casual mention into an instruction',()=>{
 const seen=(sender,text,mentions=[])=>record('org','app',message('naming',sender,text,{mentions}),'bot','owner').row;
 assert.equal(seen('owner','查一下，Helper！').addressed,1);
 assert.equal(seen('owner','please check this, helper').addressed,1);
 assert.equal(seen('alice','查一下，Helper！').addressed,0);
 assert.equal(seen('owner','我在研究 Helper').addressed,0);
 assert.equal(seen('owner','我在研究 Helper 的做法').addressed,0);
 assert.equal(seen('owner','请核对，Helper',['other']).addressed,0);
 assert.equal(seen('owner','Helper，请告知 @Other 明天开会',['other']).addressed,1);
 for(const text of ['负责人：Helper','我选的是，Helper','这个机器人叫：Helper'])
  assert.equal(seen('owner',text).addressed,0,text);
});

test('starting a topic keeps that task’s next message and final result under the same anchor',()=>offline(async()=>{
 const {placeTaskReply}=await import('../core/conversation/conversation.ts');
 const entry={...channel,id:'topics',threads:true};
 addChannel(entry);
 const start={appId:'app',platform:'topics',chatId:'topic-room',messageId:'om_root',senderId:'alice',isPrivate:false,delegated:true};
 const id=randomUUID();
 db.prepare("INSERT INTO tasks(id,space_id,status,mode,title,prompt,origin,created,updated,approved) VALUES(?,'org','queued','work','topic','report',?,?,?,?)")
  .run(id,JSON.stringify(start),now(),now(),now());
 const call=run(task(id));
 const first=await call('/send',{text:'[话题] Starting this discussion.'});
 assert.equal(first.statusCode,200,first.body);
 assert.equal(placeTaskReply(id,start,'another message').origin.inThread,true);
 assert.equal(placeTaskReply(id,{...start,appId:'other'},'a different bot').origin.inThread,false);
 assert.equal(placeTaskReply(id,start,'[群内] separate announcement').origin.inThread,false);
 assert.equal(placeTaskReply(id,start,'announcement',false).origin.inThread,false);
 assert.equal((await call('/send',{text:'The measurements are ready.'})).statusCode,200);
 assert.equal((await call('/result',{text:'The largest group was the Tuesday cohort.'})).statusCode,200);
 const rows=db.prepare("SELECT origin FROM outbox WHERE task_id=? AND kind IN ('result','message')").all(id);
 assert.equal(rows.length,3);
 assert.ok(rows.every(r=>JSON.parse(r.origin).inThread));
}));

test('a duplicate delivery summary does not create a second receipt for the owner',()=>offline(async()=>{
 const item=await inbound('no-cc','alice','reply to this topic');
 const call=run(item);
 saveCredential('org','chat',{appId:'app',ownerId:'owner',privateChatId:'owner-room',enabled:true});
 sent(item);
 await call('/result',{text:'已在群里回复大家：会议安排已经确认。'});
 assert.deepEqual(db.prepare('SELECT kind FROM outbox WHERE task_id=?').all(item.id).map(r=>r.kind),['message']);
}));


test('a status check in the bot-created topic can follow its parent task',()=>offline(async()=>{
 const parent=await inbound('auto-topic','alice','please prepare a file');
 run(parent);
 const anchor=sent(parent,{...origin(parent),inThread:true});
 record('org','app',message('auto-topic','bot','progress',{messageId:anchor,threadId:'new-topic',senderType:'app'}),'bot','owner');
 const check=message('auto-topic','alice','好了吗',{threadId:'new-topic',mentions:[]});
 await receive(channel,'org',config,check,{self:'bot'});
 await flushInbound();
 const reply=db.prepare("SELECT origin FROM outbox WHERE task_id=? AND kind='progress'").get(parent.id);
 assert.equal(JSON.parse(reply.origin).threadId,'new-topic');
}));

test('asking about a request under review does not submit it again',()=>offline(async()=>{
 const first=await inbound('approval-progress','alice','review my request');
 db.prepare("UPDATE tasks SET status='awaiting_approval',approved=NULL WHERE id=?").run(first.id);
 const question=message('approval-progress','alice','进度如何？');
 await receive(channel,'org',config,question,{self:'bot'});
 await flushInbound();
 const reply=db.prepare("SELECT body FROM outbox WHERE task_id=? AND kind='progress' ORDER BY rowid DESC LIMIT 1").get(first.id);
 assert.match(reply.body,/等审批|Waiting for approval/);
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE json_extract(origin,'$.chatId')='approval-progress'").get().n,1);
}));

test('quoting the bot to address another participant does not create a delegated request',()=>offline(async()=>{
 const item=await inbound('redirect','alice','start a discussion');
 const replyTo=sent(item);
 const someone=message('redirect','alice','@Another please work on this',{mentions:['other'],replyTo});
 assert.equal(record('org','app',someone,'bot','owner').row.addressed,0);
 const both=message('redirect','alice','@Another @Helper please review',{mentions:['other','bot'],replyTo});
 assert.equal(record('org','app',both,'bot','owner').row.addressed,1);
 const mention=message('redirect','alice','Can you check with @Another?',{mentions:['other'],replyTo});
 assert.equal(record('org','app',mention,'bot','owner').row.addressed,1);
}));

test('a silent recurring turn publishes its next wake and never queues a second execution',()=>offline(async()=>{
 const member=await inbound('scheduled-silence','alice','Check for changes every hour');
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.recurrence',json(?)) WHERE id=?")
  .run(JSON.stringify({kind:'interval',hours:1}),member.id);
 const call=run(member);
 assert.equal((await call('/result',{text:'NO_REPLY'})).statusCode,200);
 assert.equal(task(member.id).status,'scheduled');
 assert.ok(Date.parse(task(member.id).next_wake)>Date.now());
 assert.equal(db.prepare("SELECT count(*) n FROM events WHERE task_id=? AND kind='scheduled'").get(member.id).n,1);
}));
