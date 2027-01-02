// Exercise the server SDK from an authenticated extension using a disposable workspace.
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';

const dir=mkdtempSync(join(tmpdir(),'decisions-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[],agent:{name:'Helper'}});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {
 actorForUserId, choiceState, db, decisions, defineExtension, fingerprint, getActor, now,
 requireApproval, taskAuthority, teamTasks, withLocale,
}=await import('../core/sdk.ts');
const {extensions}=await import('../core/extension-loader.ts');
const {onApprovedAfterEnd}=await import('../core/access/approvals.ts');
const {onApproved}=await import('../core/conversation/owner-commands.ts');

const task=id=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const lab='lab';
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(lab,lab,now());
for (const role of ['member','admin','owner']) {
 db.prepare('INSERT INTO users(id,role,display_name,created,updated) VALUES(?,?,?,?,?)').run('test-'+role,role,role,now(),now());
}
db.prepare("INSERT INTO space_members VALUES(?,'test-member','member',?)").run(lab,now());
const owner=actorForUserId('test-owner');
const member=actorForUserId('test-member');
const app=Fastify();
const plugin=defineExtension({
 name:'decisions-test',
 routes(app) {
  app.get('/pending',async req=>decisions.list(getActor(req)));
  app.post('/decide',async req=>decisions.submit(getActor(req),req.body));
 },
});
let caller=owner;
app.addHook('onRequest',async req=>{req.actor=caller;});
plugin.routes(app);
const send=payload=>app.inject({method:'POST',url:'/decide',payload});
const insert=(id,status='running',created=now(),space=lab)=>{
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved)
  VALUES(?,?,?,? ,?,'work',?,?,?,?)`).run(id,space,'Task','Review',status,JSON.stringify({delegated:true}),created,created,
  status==='awaiting_approval'?null:created);
};
after(async()=>{await app.close();db.close();rmSync(dir,{recursive:true,force:true});});

test('request → owner decision → queue transition and replay with current authorization',async()=>{
 const {id}=await teamTasks.submit(member,{spaceId:lab,title:'Review',prompt:'资料'.repeat(500)});
 const request={kind:'task',id};
 const input={...request,action:'approve',requestId:randomUUID()};
 assert.equal(task(id).status,'awaiting_approval');
 for (caller of [null,member,actorForUserId('test-admin')]) {
  assert.equal((await app.inject('/pending')).statusCode,caller?403:401);
  assert.equal((await send(input)).statusCode,caller?403:401);
 }
 caller=owner;
 const {items}= (await app.inject('/pending')).json();
 assert.equal(items[0].summary.length,600);
 assert.equal(decisions.get(owner,request).summary,'资料'.repeat(500));
 assert.equal(decisions.get(owner,{...items[0],summary:'changed'}).summary,'资料'.repeat(500));
 assert.equal((await send({...input,actor:owner})).statusCode,400);
 assert.equal((await send({...input,id:id.slice(0,8)})).statusCode,409);
 let starts=0;
 onApproved(()=>{starts++;});
 const [first,retry]=await Promise.all([send(input),send(input)]);
 assert.equal(first.statusCode,200,first.body);
 assert.deepEqual(first.json(),retry.json());
 assert.equal(first.json().actorId,owner.userId);
 assert.equal(starts,1);
 assert.equal(task(id).status,'queued');
 assert.equal(taskAuthority(task(id)),'approved');
 assert.equal(JSON.parse(task(id).origin).approvedBy,owner.userId);
 assert.equal(choiceState({kind:'approval',ref:id}),'approved');
 assert.equal((await send({...input,action:'reject'})).statusCode,409);
 assert.equal((await send({...input,requestId:randomUUID()})).statusCode,409);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM decision_receipts WHERE task_id=?').get(id).n,1);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE task_id=? AND kind='approval'").get(id).n,1);
 assert.throws(()=>decisions.submit({...owner,spaces:['private']},input),{statusCode:403});
 db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(owner.userId);
 try {assert.equal((await send(input)).statusCode,403);}
 finally {db.prepare("UPDATE users SET status='active' WHERE id=?").run(owner.userId);}
});

test('a consumed operation remains single-use and a completed task continues only once',async()=>{
 insert('publish');
 const original=task('publish');
 const fp=fingerprint({target:'report'});
 const run=()=>requireApproval(original,'publish',fp,'Publish report',0);
 await assert.rejects(run(),{statusCode:409});
 const operation=decisions.list(owner).items.find(item=>item.taskId===original.id);
 assert.equal(operation.kind,'operation');
 assert.equal(operation.tool,'publish');
 const request={kind:operation.kind,id:operation.id,requestId:randomUUID(),action:'approve'};
 const approved=decisions.submit(owner,request);
 assert.equal(await run(),operation.id);
 assert.deepEqual(decisions.submit(owner,request),approved);
 await assert.rejects(run(),{statusCode:409});
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get(operation.id).status,'used');
 const later=decisions.list(owner).items.find(item=>item.taskId===original.id);
 db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(original.id);
 let restarts=0;
 onApprovedAfterEnd(()=>{restarts++;});
 const second={...request,id:later.id,requestId:randomUUID()};
 decisions.submit(owner,second);
 decisions.submit(owner,second);
 assert.equal(restarts,1);
});

test('question prompts are decoded before list truncation and details preserve text options',()=>{
 const body='资料'.repeat(410);
 for (const [id,value,text] of [
  ['qa1',{question:body,options:['继续','停止']},body],['qa2',{text:'Ready?'},'Ready?'],['qa3','plain','plain'],
 ]) {
  insert(id);
  db.prepare('INSERT INTO questions(id,task_id,body,created) VALUES(?,?,?,?)').run(id,id,JSON.stringify(value),now());
  const item=decisions.list(owner).items.find(q=>q.id===id);
  assert.equal(item.summary,text.slice(0,600));
  const detail=decisions.get(owner,item);
  assert.equal(detail.summary,text);
  assert.deepEqual(detail.options,value.options);
  db.prepare('DELETE FROM questions WHERE id=?').run(id);
 }
});

test('question answers cannot authorize tasks, operations or custom choices',()=>{
 insert('related','awaiting_approval');
 db.prepare("INSERT INTO questions(id,task_id,body,created) VALUES('related','related','Ready?',?)").run(now());
 const answer={id:'related',kind:'question',action:'answer',answer:'Approve',requestId:randomUUID()};
 assert.throws(()=>decisions.submit(owner,{...answer,action:'approve'}),{statusCode:400});
 assert.throws(()=>decisions.submit(owner,{...answer,kind:'choice'}),{statusCode:400});
 const stored=decisions.submit(owner,answer);
 assert.deepEqual(decisions.submit(owner,answer),stored);
 assert.throws(()=>decisions.submit(owner,{...answer,answer:'No'}),{statusCode:409});
 assert.equal(task(answer.id).approved,null);
 assert.equal(task(answer.id).status,'awaiting_approval');
 assert.equal(taskAuthority(task(answer.id)),'read');
 assert.equal(db.prepare("SELECT answer FROM questions WHERE id='related'").get().answer,'Approve');
 assert.equal(stored.answer,undefined);
 decisions.submit(owner,{kind:'task',id:answer.id,action:'reject',requestId:randomUUID()});
 assert.equal(task(answer.id).status,'cancelled');
});

test('pending pages have stable tie breaks and never disclose unavailable workspaces or expired decisions',()=>{
 const created=now();
 for (const id of ['one','two','three']) insert(id,'awaiting_approval',created);
 insert('hidden','awaiting_approval',created,'private');
 insert('expired','awaiting_approval','2020-01-01T00:00:00.000Z');
 const limited={...owner,spaces:[lab]};
 const first=decisions.list(limited,{limit:2});
 const second=decisions.list(limited,{limit:2,before:first.next});
 assert.deepEqual([...first.items,...second.items].map(r=>r.id).sort(),['one','three','two']);
 assert.equal(second.next,null);
 assert.throws(()=>decisions.get(limited,{kind:'task',id:'hidden'}),{statusCode:404});
 assert.throws(()=>decisions.submit(owner,{kind:'task',id:'expired',action:'approve',requestId:'expired'}),{statusCode:409});
 extensions.push(defineExtension({name:'restrict',authorize:(_actor,action,resource)=>{
  if (action==='space.write' && resource.spaceId===lab) return false;
 }}));
 try {
  assert.deepEqual(decisions.list(limited).items,[]);
  assert.throws(()=>decisions.submit(owner,{kind:'task',id:'one',action:'approve',requestId:'one'}),{statusCode:409});
 } finally { extensions.pop(); }
 for (const [locale,pattern] of [['en',/Pending item not found/],['zh-CN',/未找到待办事项/]]) {
  withLocale(locale,()=>assert.throws(()=>decisions.get(owner,{kind:'task',id:'missing'}),pattern));
 }
});

test('a failed transition rolls back its receipt and the same request can retry',()=>{
 insert('retry','awaiting_approval');
 const request={kind:'task',id:'retry',requestId:'recover',action:'approve'};
 db.exec(`CREATE TEMP TRIGGER prevent_queue BEFORE UPDATE OF status ON tasks
  WHEN OLD.id='retry' BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END`);
 try {assert.throws(()=>decisions.submit(owner,request),/queue unavailable/);}
 finally {db.exec('DROP TRIGGER prevent_queue');}
 assert.equal(task(request.id).status,'awaiting_approval');
 assert.equal(db.prepare("SELECT 1 FROM decision_receipts WHERE request_id='recover'").get(),undefined);
 assert.equal(decisions.submit(owner,request).requestId,'recover');
 assert.equal(task(request.id).status,'queued');
});

test('stopped and expired operations are never offered and cannot trigger continuations',async()=>{
 const actions = [];
 onApprovedAfterEnd((_,task)=>actions.push(task.id));
 for (const status of ['paused','cancelled','expired','rejected']) {
  const taskId = 'operation-'+status;
  insert(taskId);
  await assert.rejects(requireApproval(task(taskId),'publish','test','Review',0),{statusCode:409});
  const {id} = db.prepare('SELECT id FROM op_approvals WHERE task_id=?').get(taskId);
  const target={id,kind:'operation'};
  if (status==='rejected') {
   decisions.submit(owner,{...target,action:'reject',requestId:randomUUID()});
   assert.equal(choiceState({kind:'opapproval',ref:id}),'rejected');
  } else if (status==='expired') {
   db.prepare("UPDATE op_approvals SET created='2020-01-01T00:00:00.000Z' WHERE id=?").run(id);
  } else {
   db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status,taskId);
  }
  assert.throws(()=>decisions.get(owner,target),{statusCode:404});
  assert.throws(()=>decisions.submit(owner,{...target,requestId:randomUUID(),action:'approve'}),{statusCode:409});
 }
 assert.deepEqual(actions,[]);
});
