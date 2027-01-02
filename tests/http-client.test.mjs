import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

test('packed client → signed-in users → thread, task, decision replay, cursor and revocation',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'client-v1-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const {version}=JSON.parse(readFileSync('package.json','utf8'));
 execFileSync(process.execPath,['scripts/client.mjs','pack',dir],{stdio:'pipe'});
 const dest=join(dir,'node_modules/@herald/client');
 mkdirSync(dest,{recursive:true});
 execFileSync('tar',['-xzf',join(dir,'herald-client-'+version+'.tgz'),'-C',dest,'--strip-components=1']);
 writeFileSync(join(dir,'use.mjs'),"export * from '@herald/client';");
 writeFileSync(join(dir,'types.mts'),`
  import {createClient,type DecisionInput,type TaskFact} from '@herald/client';
  const api = createClient('https://service.example');
  export const submit = (input:DecisionInput)=>api.decide(input);
  export const chat = () => api.send('main', {text:'draft',silent:true});
  export const task = () => api.submit({spaceId:'room',title:'report',prompt:'draft',silent:true});
  export const read = async (spaceId:string):Promise<TaskFact[]> => (await api.events({spaceId})).items;
 `);
 writeFileSync(join(dir,'tsconfig.json'),JSON.stringify({compilerOptions:{
  strict:true,noEmit:true,target:'ES2022',module:'NodeNext',types:[],lib:['DOM','ES2022'],
 }}));
 execFileSync(process.execPath,['node_modules/typescript/bin/tsc','-p',dir],{stdio:'pipe'});
 const {createClient,HeraldError}=await import(pathToFileURL(join(dir,'use.mjs')).href);

 process.env.HERALD_DATA=join(dir,'data');
 process.env.HERALD_KEY=join(dir,'key');
 process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[]});
 writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
 const {db,now}=await import('../core/store.ts');
 const {clientRoutes}=await import('../core/api/client.ts');
 const {languageHooks}=await import('../core/api/languages.ts');
 const {startSession,authenticated}=await import('../core/api/auth.ts');
 const app=Fastify();
 t.after(async()=>{await app.close();db.close();});
 languageHooks(app);
 await app.register(cookie);
 app.addHook('onRequest',async(req,reply)=>{
  if(!authenticated(req)) return reply.code(401).send({error:'Sign in'});
 });
 clientRoutes(app);

 const spaceId='room';
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(spaceId,'Room',now());
 db.prepare("INSERT INTO users(id,role,display_name,created,updated,meta) VALUES('sam','member','Sam',?,?,?)")
  .run(now(),now(),JSON.stringify({language:{locale:'zh-CN'}}));
 db.prepare("INSERT INTO space_members VALUES(?,'sam','member',?)").run(spaceId,now());

 function connect(user) {
  let session='';
  if(user)startSession({setCookie:(name,value)=>{session=name+'='+value;}},user);
  return createClient('https://service.example',{locale:'en',fetch:async(url,init)=>{
   assert.equal(url.origin,'https://service.example');
   assert.equal(init.redirect,'error');
   if(init.method==='POST')assert.equal(init.headers.get('origin'),url.origin);
   const res=await app.inject({url:url.pathname+url.search,method:init.method,
    headers:{...Object.fromEntries(init.headers),cookie:session},payload:init.body});
   return new Response(res.body,{status:res.statusCode});
  }});
 }
 const fails=(status,code)=>err=>err instanceof HeraldError&&err.status===status&&(!code||err.code===code);
 const owner=connect('owner'),member=connect('sam');
 await assert.rejects(connect().session(),fails(401));
 assert.equal((await owner.session()).locale,'en');
 const session=await member.session();
 assert.equal(session.formats.database,'0.0.1');
 assert.equal(session.locale,'zh-CN');
 assert.equal(session.apiVersion,1);
 assert.equal(session.version,version);
 assert.deepEqual(session.writableSpaces,[spaceId]);
 await assert.rejects(member.decisions(),fails(403));
 const thread=await member.createThread({spaceId,title:'Plan'});
 const listed=(await member.threads()).threads.find(row=>row.id===thread.id);
 assert.ok(listed);
 for (const key of ['userId','running','pendingApprovals']) assert.ok(!(key in listed));
 const sent=await member.send(thread.id,{text:'Hello',mode:'qa',silent:true});
 const origin=id=>JSON.parse(db.prepare('SELECT origin FROM tasks WHERE id=?').get(id).origin);
 assert.equal(origin(sent.taskId).silent,undefined);
 assert.equal(sent.awaitingApproval,true);
 assert.equal((await member.messages(thread.id)).messages.at(-1).userText,'Hello');
 assert.equal('sessionKey' in sent,false);

 const activity=await member.activity(spaceId);
 assert.equal(activity.spaceId,spaceId);
 assert.deepEqual(Object.keys(activity).sort(),['cursor','queued','running','spaceId']);
 const cursor=activity.cursor;
 const submission=await member.submit({spaceId,title:'Review',prompt:'Check the details'});
 assert.equal(submission.awaitingApproval,true);
 const task=await member.task(submission.id);
 assert.equal(task.status,'awaiting_approval');
 assert.equal('origin' in task,false);
 assert.ok((await member.tasks({space:spaceId})).tasks.some(row=>row.id===task.id));
 const first=await owner.decisions({spaceId,limit:1});
 assert.ok(first.next);
 const second=await owner.decisions({spaceId,limit:1,before:first.next});
 assert.notEqual(first.items[0].id,second.items[0].id);
 const pending=[...first.items,...second.items].find(item=>item.id===task.id);
 await member.control(sent.taskId,'cancel');
 assert.equal((await member.task(sent.taskId)).status,'cancelled');
 const request={kind:'task',id:pending.id};
 assert.equal((await owner.decision(request)).taskId,task.id);
 const decision={...request,action:'reject',requestId:randomUUID()};
 await assert.rejects(member.decide(decision),fails(403));
 const receipt=await owner.decide(decision);
 assert.deepEqual(await owner.decide(decision),receipt);
 await assert.rejects(owner.decide({...decision,action:'approve'}),fails(409));
 const {quiescent}=await import('../core/tasks/lifecycle.ts');
 await quiescent(async()=>{
  const job=await owner.submit({spaceId,title:'Report',prompt:'Draft a report',silent:true});
  const turn=await owner.send('main',{text:'Summarize',spaceId,newSession:true,silent:true});
  assert.equal(origin(job.id).silent,true);
  assert.equal(origin(turn.taskId).silent,true);
  await new Promise(resolve=>setImmediate(resolve));
 });
 const delta=await member.events({spaceId,after:cursor});
 assert.ok(delta.items.some(item=>item.taskId===task.id && item.status==='cancelled'));
 assert.deepEqual((await member.events({spaceId,after:delta.cursor})).items,[]);
 await assert.rejects(owner.events({spaceId,after:delta.cursor}),fails(400,'INVALID_EVENT_QUERY'));
 db.prepare("DELETE FROM space_members WHERE user_id='sam'").run();
 await assert.rejects(member.activity(spaceId),fails(403,'EVENT_ACCESS_DENIED'));
 await assert.rejects(member.events({spaceId,after:delta.cursor}),fails(403,'EVENT_ACCESS_DENIED'));
 await assert.rejects(member.task(task.id),fails(404,'TASK_NOT_FOUND'));
 await assert.rejects(member.messages(thread.id),fails(403));
});
