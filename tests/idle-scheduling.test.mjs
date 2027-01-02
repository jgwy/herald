import assert from 'node:assert/strict';
import {after,test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';

const root=mkdtempSync(join(tmpdir(),'host-admission-'));
process.env.HERALD_DATA=root;
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_INSTANCE='isolated';
process.env.HERALD_PROFILE=JSON.stringify({extensions:[],scheduler:{minFreeMiB:256,maxStarting:1}});
writeFileSync(process.env.HERALD_KEY,randomBytes(32));
const {db,now,setSetting}=await import('../core/store.ts');
const {idleProxies}=await import('../core/container/egress-idle.ts');
const {running,dispatchPass,pickNext,cooldown,dispatchPaused}=await import('../core/tasks/scheduler.ts');
after(()=>{db.close();rmSync(root,{recursive:true,force:true});});

test('concurrent launches share a wake, a detached worker prevents parking, and a late wake waits for stop',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const id='a'.repeat(64),owner='b'.repeat(64);
 const gate=Promise.withResolvers(),calls=[];
 let busy=true,detached=true;
 const run=async(cmd,...args)=>{
  calls.push([cmd,...args]);
  if(cmd==='ps') {
   if(!args.includes('--no-trunc'))return detached?'worker':'';
   return args.at(-1).endsWith(':owner')?owner:id;
  }
  if(cmd==='stop') {await gate.promise;return '';}
  if(cmd==='inspect') return id+' isolated:read false';
  return '';
 };
 assert.throws(()=>idleProxies(1,()=>false),/egressIdleSeconds/);
 const idle=idleProxies(30,()=>busy,run,async()=>true);
 try {
  t.mock.timers.tick(30000);await tick();
  assert.equal(calls.length,0);
  busy=false;
  t.mock.timers.tick(30000);await tick();
  assert.equal(calls.length,1);
  detached=false;
  t.mock.timers.tick(30000);await tick();
  assert.deepEqual(calls.at(-1),['stop','-t','5',id,owner]);
  busy=true;
  const jobs=Array.from({length:20},()=>idle.ensure('read'));
  await tick();
  assert.equal(calls.at(-1)[0],'stop');
  gate.resolve();
  await Promise.all(jobs);
  assert.deepEqual(calls.filter(([cmd])=>cmd==='start'),[['start',id]]);
  assert.equal(calls.find(([cmd])=>cmd==='inspect').at(-1),'isolated-egress');
 }finally{gate.resolve();idle.close();}
});

test('an unlabelled proxy is never started, and a failed wake can be retried',async()=>{
 const id='f'.repeat(64);
 let tag='foreign:owner',starts=0;
 const idle=idleProxies(60,()=>false,async(cmd,...args)=>{
  if(cmd==='inspect')return id+' '+tag+' false';
  if(cmd==='start'){starts++;assert.equal(args[0],id);}
  return '';
 },async()=>true);
 try{
  await assert.rejects(idle.ensure('owner'),/Unexpected egress/);
  assert.equal(starts,0);
  tag='isolated:owner';
  await idle.ensure('owner');
  assert.equal(starts,1);
 }finally{idle.close();}
});

test('host pressure and startup limits leave work queued, including its original session key',async t=>{
 const timestamp=now();
 const add=db.prepare(`INSERT INTO tasks(id,space_id,status,title,prompt,mode,created,updated,origin,session_key)
  VALUES(?,'private','queued','sample',?,?,?,?,'{"platform":"web","webThread":"topic"}',?)`);
 add.run('a','summary','distill',timestamp,timestamp,'background');
 add.run('b','busy thread','work',timestamp,timestamp,'busy');
 add.run('c','free thread','work',timestamp,timestamp,'free');
 const next=()=>pickNext(new Set());
 const memory=t.mock.method(process,'availableMemory',()=>32*1024**2);
 running.set('active',{sessionKey:'busy',space:'private'});
 await dispatchPass();
 assert.equal(dispatchPaused(),true);
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE status='queued' AND attempts=0").get().n,3);
 memory.mock.mockImplementation(()=>1024**3);
 running.set('starting',{sessionKey:'alloc',starting:true});
 await dispatchPass();
 assert.equal(dispatchPaused(),false);
 assert.equal(db.prepare("SELECT session_key FROM tasks WHERE id='b'").get().session_key,'busy');
 running.delete('starting');
 const chosen=next();
 assert.equal(chosen.id,'c');
 assert.equal(chosen.prompt,'free thread');
 cooldown.set('c',Date.now()+60000);
 assert.match(next().session_key,/^busy~p/);
 cooldown.set('c',Date.now()-1);
 assert.equal(pickNext(new Set(['b'])).id,'c');
 assert.equal(cooldown.size,0);
 assert.equal(pickNext(new Set(['b','c'])).id,'a');
 setSetting('collab',{maxParallel:1});
 assert.equal(pickNext(new Set(['b','c'])),null);
 running.clear();
});

test('queued work and due wakes share creation order including rowid ties',()=>{
 const insert=db.prepare(`INSERT INTO tasks(id,space_id,status,title,prompt,mode,created,updated,next_wake,origin)
  VALUES(?,'private',?,'queued or scheduled','sample','work',?,?,?,'{"platform":"web"}')`);
 const at=now(),later=new Date(Date.now()+60000).toISOString();
 const skip=new Set(db.prepare('SELECT id FROM tasks').all().map(row=>row.id));
 insert.run('future','scheduled',at,at,later);
 insert.run('first-wake','scheduled',at,at,at);
 insert.run('next-queued','queued',at,at,null);
 insert.run('second-wake','scheduled',at,at,at);
 insert.run('last-queued','queued',at,at,null);
 const order=[];
 for(let i=0;i<4;i++){
  const selected=pickNext(skip);
  order.push(selected.id);
  skip.add(selected.id);
 }
 assert.deepEqual(order,['first-wake','next-queued','second-wake','last-queued']);
 assert.equal(pickNext(skip),null);
});
