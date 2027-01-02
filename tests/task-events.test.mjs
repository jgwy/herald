import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dir=mkdtempSync(join(tmpdir(),'task-events-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {actorForUserId,db,emitCoreEvent,event,hash,now,recorded,taskEvents,withLocale}=await import('../core/sdk.ts');
const {extensions}=await import('../core/extension-loader.ts');
const {readSkill}=await import('../core/knowledge/skills.ts');
const {FACT_WINDOW}=await import('../core/db/task-facts.ts');
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});

for (const id of ['red','blue','busy']) {
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(id,id,now());
}
db.prepare("INSERT INTO users(id,role,display_name,created,updated) VALUES('member','member','Member',?,?)").run(now(),now());
db.prepare("INSERT INTO space_members VALUES('blue','member','member',?)").run(now());
const owner=actorForUserId('owner');
const member=actorForUserId('member');
const start=(id,space,origin={})=>db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
 VALUES(?,?,'sensitive title','sensitive prompt','queued','work',?,?,?)`).run(id,space,JSON.stringify(origin),now(),now());
const setStatus=db.prepare('UPDATE tasks SET status=? WHERE id=?');

test('transactional task history survives restarts, records only host observations and never includes payloads',async()=>{
 const spaceId='red',taskId='first';
 const begin=taskEvents.read(owner,{spaceId});
 db.exec('BEGIN');
 start('rolled-back',spaceId);
 assert.throws(()=>taskEvents.read(owner,{spaceId}),{statusCode:409,code:'EVENT_TRANSACTION_OPEN'});
 db.exec('ROLLBACK');
 start(taskId,spaceId);
 emitCoreEvent({type:'task.completed',taskId,spaceId,data:{status:'complete'}});
 event('task','sensitive data',spaceId,taskId);
 setStatus.run('queued',taskId);
 setStatus.run('running',taskId);
 const fixture=join(dir,'ext','skills','example-observation');
 mkdirSync(fixture,{recursive:true});
 const content='---\nname: example-observation\ndescription: Example\n---\nSensitive content';
 writeFileSync(join(fixture,'SKILL.md'),content);
 extensions.push({name:'example',dir:join(dir,'ext')});
 try { readSkill('example-observation',db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId)); }
 finally { extensions.pop(); }
 const write=()=>recorded({task_id:taskId},{tool:'store',input:'sensitive arguments'},async()=>({saved:'sensitive result'}));
 await write();
 await write();
 await assert.rejects(recorded({task_id:taskId},{tool:'copy'},async()=>{throw Object.assign(new Error('sensitive path'),{statusCode:400});}));
 await recorded({task_id:taskId},{tool:'send'},async()=>({ok:false}));
 const feedback={spaceId,taskId,feedback:'up'};
 assert.throws(()=>taskEvents.feedback(owner,feedback),{statusCode:404});
 setStatus.run('complete',taskId);
 assert.ok(taskEvents.feedback(owner,feedback).changed);
 assert.ok(!taskEvents.feedback(owner,feedback).changed);
 const page=taskEvents.read(owner,{spaceId,after:begin.cursor,limit:2});
 assert.equal(page.hasMore,true);
 assert.deepEqual(page.items.map(x=>x.type),['task.queued','task.running']);
 const rest=taskEvents.read(owner,{spaceId,after:page.cursor});
 assert.equal(rest.hasMore,false);
 assert.deepEqual(rest.items.map(x=>x.type),['skill.read','operation.finished','operation.finished','operation.finished','task.completed','task.feedback']);
 assert.equal(rest.items[0].revision,hash(content));
 assert.equal(rest.items[0].skill,'example-observation');
 assert.deepEqual(rest.items.slice(1,4).map(x=>[x.tool,x.outcome]),[['store','done'],['copy','failed'],['send','unknown']]);
 assert.equal(rest.items.at(-1).feedback,'up');
 assert.doesNotMatch(JSON.stringify(rest),/sensitive/i);
 const restart=execFileSync(process.execPath,['--input-type=module','-e',`
  import {actorForUserId,taskEvents,db} from './core/sdk.ts';
  const page=taskEvents.read(actorForUserId('owner'),JSON.parse(process.argv[1]));
  console.log(JSON.stringify(page.items));
  db.close();
 `,JSON.stringify({spaceId,after:page.cursor})],{encoding:'utf8'});
 assert.deepEqual(JSON.parse(restart.trim().split('\n').at(-1)),rest.items);
 assert.deepEqual(taskEvents.read(owner,{spaceId,after:rest.cursor}).items,[]);
});

test('pagination rechecks workspace and thread visibility and stops on revocation',async()=>{
 const spaceId='blue';
 start('other',spaceId,{platform:'web',userId:'other'});
 start('mine',spaceId,{platform:'web',userId:'member'});
 setStatus.run('complete','mine');
 const feedback={spaceId,taskId:'mine',feedback:'down'};
 assert.throws(()=>taskEvents.feedback(member,feedback),{statusCode:403});
 taskEvents.feedback(owner,feedback);
 const snapshot=taskEvents.activity(member,{spaceId});
 assert.equal(snapshot.queued,0);
 assert.equal(taskEvents.activity(owner,{spaceId}).queued,1);
 assert.equal(snapshot.running,0);
 assert.throws(()=>taskEvents.activity(member,{spaceId:'red'}),{statusCode:403});
 const page=taskEvents.read(member,{spaceId});
 assert.deepEqual(page.items.map(x=>x.taskId),['mine','mine']);
 assert.ok(page.items.every(x=>!Object.hasOwn(x,'seq')));
 assert.throws(()=>taskEvents.read(member,{spaceId:'red'}),{statusCode:403});
 assert.throws(()=>taskEvents.read(owner,{spaceId,after:page.cursor}),{statusCode:400});
 const {cursor}=taskEvents.read(owner,{spaceId});
 assert.throws(()=>taskEvents.read(owner,{spaceId:'red',after:cursor}),{statusCode:400});
 assert.throws(()=>taskEvents.read(owner,{spaceId,after:cursor+'!'}),{statusCode:400});
 assert.throws(()=>taskEvents.read({...owner,spaces:['red']},{spaceId}),{statusCode:403});
 const abort=new AbortController();
 const stream=taskEvents.follow(member,{spaceId,limit:1},abort.signal);
 assert.equal((await stream.next()).value.items[0].taskId,'mine');
 db.exec("DELETE FROM space_members WHERE user_id='member'");
 await assert.rejects(stream.next(),{statusCode:403});
 abort.abort();
 assert.equal((await taskEvents.follow(owner,{spaceId},abort.signal).next()).done,true);
 db.exec("DELETE FROM tasks WHERE id='mine'");
 assert.deepEqual(taskEvents.read(owner,{spaceId}).items.map(x=>x.taskId),['other']);
});

test('workspace retention bounds history and signals gaps without expiring other workspaces',()=>{
 const spaceId='busy';
 const zero=taskEvents.read(owner,{spaceId}).cursor;
 const other=taskEvents.read(owner,{spaceId:'red'}).cursor;
 start('cycle',spaceId);
 const first=taskEvents.read(owner,{spaceId}).cursor;
 db.exec('BEGIN');
 for(let i=0;i<FACT_WINDOW;i++) setStatus.run(i%2?'queued':'running','cycle');
 db.exec('COMMIT');
 assert.equal(db.prepare("SELECT count(*) n FROM task_facts WHERE space_id='busy'").get().n,FACT_WINDOW);
 assert.equal(taskEvents.read(owner,{spaceId,after:first,limit:1}).items[0].status,'running');
 for(const locale of ['en','zh-CN']) withLocale(locale,()=>{
  assert.throws(()=>taskEvents.read(owner,{spaceId,after:zero}),{code:'EVENT_CURSOR_EXPIRED',statusCode:410,message:locale==='en'?/Reload/:/重新/});
 });
 assert.equal(taskEvents.read(owner,{spaceId:'red',after:other}).items.length,0);
});

test('the activity snapshot resumes from exactly its committed event boundary',()=>{
 const spaceId='red';
 const before=taskEvents.activity(owner,{spaceId});
 start('snapshot-a',spaceId);start('snapshot-b',spaceId);
 setStatus.run('running','snapshot-a');
 setStatus.run('running','snapshot-b');
 const both=taskEvents.activity(owner,{spaceId});
 assert.equal(both.running,before.running+2);
 assert.equal(both.queued,before.queued);
 setStatus.run('complete','snapshot-a');
 const delta=taskEvents.read(owner,{spaceId,after:both.cursor});
 assert.deepEqual(delta.items.map(e=>e.taskId),['snapshot-a']);
 assert.equal(taskEvents.activity(owner,{spaceId}).running,before.running+1);
 db.exec('BEGIN');
 try {assert.throws(()=>taskEvents.activity(owner,{spaceId}),{statusCode:409});}
 finally {db.exec('ROLLBACK');}
});
