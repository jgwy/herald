import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';
import {setImmediate as next} from 'node:timers/promises';
import Fastify from 'fastify';

const root=mkdtempSync(join(tmpdir(),'workspace-sdk-'));
process.env.HERALD_DATA=root;
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_PROFILE=JSON.stringify({
 agent:{name:'Helper'},owner:{name:'Operator'},mode:'team',extensions:[],
 scenes:[{id:'space-a',main:true}],hookLimits:{transfer:{bodyLimit:8*1024*1024,perMinute:900}},
});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,setSetting,saveCredential,actorForUserId,teamTasks,webChat,teamContext,saveTeamPolicy,memberConfig,
 taskAuthority,bindChannelMember,channelMember,unbindChannelMember,workspaceOf,hash,hookLimits}=await import('../core/sdk.ts');
const {extensions,mountHooks,startExtension,stopExtension}=await import('../core/extensions.ts');
const {worker}=await import('../core/broker/context.ts');
const {startTaskInner}=await import('../core/tasks/start.ts');
const {quiescent}=await import('../core/tasks/lifecycle.ts');
const {receive,flushInbound}=await import('../core/conversation/inbound.ts');
const task=id=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);

for(const id of ['space-a','space-b']){
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(id,id,now());
}
for(const id of ['alice','bob','reviewer']){
 db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?, ?,?)")
  .run(id,id,id==='reviewer'?'admin':'member',now(),now());
 db.prepare("INSERT INTO space_members VALUES('space-a',?,'member',?)").run(id,now());
}
const owner=actorForUserId('owner'),alice=actorForUserId('alice'),bob=actorForUserId('bob');
after(()=>{db.close();rmSync(root,{recursive:true,force:true});});

test('a deployment can allow 8 MiB raw chunks for one plugin only, enforcing both byte and rate ceilings',async()=>{
 const desired={bodyLimit:16*1024*1024,perMinute:1000};
 const hooks=app=>app.post('/chunk',{bodyLimit:32*1024*1024},async req=>({size:req.body.length,raw:Buffer.isBuffer(req.body)}));
 const list=['transfer','ordinary','limited'].map(name=>({name,hooks,hookLimits:name==='limited'?{perMinute:1}:desired}));
 assert.deepEqual(hookLimits(list[0]),{bodyLimit:8*1024*1024,perMinute:900});
 assert.deepEqual(hookLimits(list[1]),{bodyLimit:1024*1024,perMinute:600});
 extensions.push(...list);
 const app=Fastify({bodyLimit:2*1024*1024});
 try {
  mountHooks(app);
  const send=(name,size)=>app.inject({url:'/api/hooks/'+name+'/chunk',method:'POST',payload:Buffer.alloc(size),headers:{'content-type':'application/octet-stream'}});
  const size=8*1024*1024;
  assert.deepEqual((await send('transfer',size)).json(),{size,raw:true});
  assert.equal((await send('transfer',size+1)).statusCode,413);
  assert.equal((await send('ordinary',1024*1024+1)).statusCode,413);
  assert.equal((await send('limited',32)).statusCode,200);
  assert.equal((await send('limited',32)).statusCode,429);
 } finally { await app.close(); extensions.splice(0); }
});

test('scoped SDK submission, private and shared workspaces, policy change at startup and worker call',()=>quiescent(async()=>{
 const request={spaceId:'space-a',title:'fixture',prompt:'private context'};
 const policy={chat:'members',web:'delegated',memberConfig:false};
 try{
  const old=await teamTasks.submit(alice,request);
  assert.equal(old.awaitingApproval,true);
  assert.throws(()=>saveTeamPolicy(alice,'space-a',policy),{statusCode:403});
  saveTeamPolicy(owner,'space-a',policy);
  assert.equal(task(old.id).status,'awaiting_approval');
  const a=await teamTasks.submit(alice,{...request,isOwner:true,origin:{isOwner:true}});
  const b=await teamTasks.submit(bob,request);
  assert.equal(a.awaitingApproval,false);
  assert.equal(taskAuthority(task(a.id)),'delegated');
  assert.equal(teamContext(task(a.id)).userId,'alice');
  assert.notEqual(workspaceOf(task(a.id)),workspaceOf(task(b.id)));
  assert.ok(!teamTasks.list(actorForUserId('reviewer')).tasks.some(t=>t.id===a.id));
  const page=teamTasks.list(alice);
  assert.ok(page.tasks.some(t=>t.id===a.id));
  assert.ok(page.tasks.every(t=>t.id!==b.id && !('origin' in t)));
  const thread=webChat.createThread(alice,{spaceId:'space-a',shared:true,title:'Planning'});
  const sent=await webChat.sendMessage(owner,thread.id,{text:'First agenda'});
  const t=task(sent.taskId);
  assert.equal(teamContext(t).visibility,'space');
  assert.equal(taskAuthority(t),'delegated');
  const answer={...t,origin:JSON.stringify({...JSON.parse(t.origin),ownerAnswerId:'private-answer'})};
  assert.notEqual(workspaceOf(answer),workspaceOf(t));
  assert.notEqual(workspaceOf(t),workspaceOf(task(a.id)));
  assert.notEqual(workspaceOf(t),workspaceOf({space_id:'space-a',origin:'{}'}));
  db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(a.id);
  db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash('test'),a.id,'space-a',Date.now()+60000);
  const req={headers:{authorization:'Bearer test'},url:'/progress'};
  assert.equal(worker(req).team.userId,'alice');
  saveTeamPolicy(owner,'space-a',{...policy,web:'review'});
  assert.throws(()=>worker(req),{statusCode:403});
  await startTaskInner('space-a',task(b.id));
  assert.equal(task(b.id).status,'cancelled');
  await assert.rejects(teamTasks.submit({...alice,spaces:[]},request),{statusCode:403});
 } finally {await next();}
}));

test('channel membership is app scoped, cannot promote a member and is rechecked after unlink',()=>quiescent(async()=>{
 const id={platform:'chat',appId:'app',senderId:'sender'};
 const active={appId:id.appId,ownerId:'lead',enabled:true};
 saveCredential('space-a','chat',active);
 const submit=async()=>{
  const m={messageId:randomUUID(),chatId:'room',senderId:id.senderId,senderName:'A',senderType:'user',
   text:'prepare the weekly report',mentions:['bot'],isPrivate:false,source:'event',created:now()};
  await receive({id:'chat',label:'Chat',appName:'Chat'},'space-a',{appId:'app',ownerId:'lead'},m,{self:'bot'});
  await flushInbound();
  return db.prepare('SELECT task_id FROM chat_messages WHERE message_id=?').get(m.messageId).task_id;
 };
 try{
  const policy={web:'review',chat:'members',memberConfig:false};
  saveTeamPolicy(owner,'space-a',policy);
  assert.equal(await submit(),null);
  assert.throws(()=>bindChannelMember(alice,id,'bob'),{statusCode:403});
  bindChannelMember(owner,id,'alice');
  assert.equal(channelMember({...id,appId:'other'}),null);
  assert.throws(()=>bindChannelMember(owner,id,'bob'),{statusCode:409});
  const t=task(await submit());
  assert.equal(teamContext(t).userId,'alice');
  assert.equal(teamContext(t).visibility,'space');
  assert.equal(taskAuthority(t),'delegated');
  assert.equal(memberConfig(t),false);
  const {requireCurrentMembership}=await import('../core/team/policy.ts');
  requireCurrentMembership(t);
  for (const change of [{enabled:false},{appId:'new'},{ownerId:'sender'}]) {
   saveCredential('space-a','chat',{...active,...change});
   assert.throws(()=>requireCurrentMembership(t),{statusCode:403});
  }
  saveCredential('space-a','chat',active);
  unbindChannelMember(owner,id,'alice');
  await startTaskInner(t.space_id,t);
  assert.equal(task(t.id).status,'cancelled');
  saveTeamPolicy(owner,'space-a',{...policy,chat:'review'});
  assert.equal(task(await submit()).status,'awaiting_approval');
 } finally {await next();}
}));

test('ambient intake drops revoked and unbound senders before publishing a batch',()=>quiescent(async()=>{
 const {ambientCollect}=await import('../core/conversation/inbound/admission.ts');
 setSetting('collab',{implicitReplies:true,ambientMinutes:5,ambientDailyMax:30});
 const c={enabled:true, appId:'listen-app', ownerId:'lead'};
 saveCredential('space-a','chat',c);
 saveTeamPolicy(owner,'space-a',{web:'review',chat:'members',memberConfig:false});
 const channel={id:'chat',appName:'Chat',admit:(config,senderId,m)=>!config.reject || m.text!==config.reject};
 const id={platform:'chat',appId:c.appId,senderId:'sender'};
 const collect=(senderId,text)=>ambientCollect('space-a',channel,c,{
  messageId:randomUUID(),senderId,senderType:'user',text,chatId:'ambient',created:now(),
 },{id:randomUUID()},10);
 bindChannelMember(owner,id,'alice');
 bindChannelMember(owner,{...id,senderId:'other'},'bob');
 collect('sender','revoked sender message');
 unbindChannelMember(owner,id,'alice');
 collect('unknown','unbound sender message');
 collect('other','before channel policy update');
 saveCredential('space-a','chat',{...c,reject:'before channel policy update'});
 collect('other','weekly planning needs a new schedule');
 await new Promise(resolve=>setTimeout(resolve,100));
 const rows=db.prepare("SELECT * FROM tasks WHERE json_extract(origin,'$.chatId')='ambient'").all();
 assert.equal(rows.length,1);
 assert.doesNotMatch(rows[0].prompt,/revoked|unbound|before channel policy update/);
 assert.match(rows[0].prompt,/weekly planning/);
 assert.equal(JSON.parse(rows[0].origin).teamUserId,'bob');
 assert.equal(taskAuthority(rows[0]),'read');
}));

test('supervisor groups keep the workspace policy and private channel sessions follow the bound account',()=>quiescent(async()=>{
 const {webTaskVisible}=await import('../core/auth/web-task.ts');
 const {sessionBase}=await import('../core/conversation/chats.ts');
 const channel={id:'chat',label:'Chat',appName:'Chat',globalGroups:true};
 const c={appId:'supervisor',ownerId:'lead',enabled:true};
 const subject={platform:'chat',appId:c.appId,senderId:'human'};
 const submit=async(isPrivate=false)=>{
  const m={messageId:randomUUID(),chatId:isPrivate?'direct':'group',senderId:subject.senderId,
   senderName:'Member',senderType:'user',text:'please prepare a report',mentions:['bot'],isPrivate,source:'event',created:now()};
  await receive(channel,'space-a',c,m,{self:'bot'});
  await flushInbound();
  return db.prepare('SELECT task_id FROM chat_messages WHERE message_id=?').get(m.messageId).task_id;
 };
 try{
  setSetting('supervisor',{spaceId:'space-a',kind:'chat',appId:c.appId});
  saveCredential('space-a','chat',c);
  const policy={web:'review',chat:'members',memberConfig:false};
  saveTeamPolicy(owner,'space-a',policy);
  assert.equal(await submit(),null);
  bindChannelMember(owner,subject,'alice');
  const group=task(await submit());
  assert.equal(group.space_id,'space-a');
  assert.equal(taskAuthority(group),'delegated');
  const a=task(await submit(true));
  assert.equal(teamContext(a).visibility,'private');
  assert.notEqual(workspaceOf(a),workspaceOf(group));
  assert.equal(webTaskVisible(group,a.id),false);
  assert.equal(webTaskVisible(a,a.id),true);
  const o=JSON.parse(a.origin);
  assert.notEqual(sessionBase('space-a',o),sessionBase('space-a',{...o,teamUserId:null,threadId:'alice'}));
  unbindChannelMember(owner,subject,'alice');
  bindChannelMember(owner,subject,'bob');
  const b=task(await submit(true));
  assert.notEqual(a.session_key,b.session_key);
  assert.notEqual(workspaceOf(a),workspaceOf(b));
  assert.equal(webTaskVisible(b,a.id),false);
  saveTeamPolicy(owner,'space-a',{...policy,chat:'review'});
  assert.equal(task(await submit()).status,'awaiting_approval');
 } finally {setSetting('supervisor',null); await next();}
}));

test('webhook handlers run only while the receiving extension is ready',async()=>{
 const gate=Promise.withResolvers();
 let calls=0;
 const receiver={name:'receiver',start:()=>gate.promise,hooks:app=>app.post('/',async()=>({calls:++calls}))};
 const app=Fastify();
 extensions.push(receiver);
 try {
  mountHooks(app);
  const send=()=>app.inject({method:'POST',url:'/api/hooks/receiver',payload:{}});
  const started=startExtension(receiver);
  const early=await send();
  assert.equal(early.statusCode,503);
  assert.equal(early.headers['retry-after'],'1');
  gate.resolve();
  await started;
  assert.deepEqual((await send()).json(),{calls:1});
  await stopExtension(receiver);
  assert.equal((await send()).statusCode,503);
  assert.equal(calls,1);
 } finally { gate.resolve(); await app.close(); extensions.splice(0); }
});
