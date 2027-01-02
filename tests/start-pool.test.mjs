import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {startPool} from '../core/tasks/start-pool.ts';

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'launch-'));
 const file=join(dir,'slots.db');
 const pools=[];
 t.after(()=>{
  for(const p of pools)p.close();
  rmSync(dir,{recursive:true,force:true});
 });
 return {dir,file,client(slots=1){const pool=startPool({file,slots});pools.push(pool);return pool;}};
}

test('a waiting process gets the next slot before a repeated start, and cancellation removes its ticket',t=>{
 const {client}=fixture(t);
 const a=client(),b=client(),c=client();
 const first=a.acquire();
 assert.ok(first.valid());
 assert.equal(b.acquire(),null);
 assert.equal(c.acquire(),null);
 first.release();first.release();
 assert.equal(a.acquire(),null);
 assert.equal(c.acquire(),null);
 const second=b.acquire();
 assert.ok(second.valid());
 c.withdraw();
 second.release();
 const third=a.acquire();
 assert.ok(third.valid());
 third.release();
 assert.throws(()=>startPool({file:'relative',slots:1}),/startPool/);
 assert.throws(()=>client(0),/startPool/);
});

test('expiry recovers a crashed holder and an abandoned waiter, stale releases cannot free newer leases',t=>{
 t.mock.timers.enable({apis:['Date']});
 const {client}=fixture(t);
 const a=client(),b=client(),c=client();
 const first=a.acquire();
 assert.equal(b.acquire(),null);
 t.mock.timers.tick(30001);
 assert.equal(first.valid(),false);
 const next=c.acquire();
 assert.ok(next.valid());
 first.release();
 assert.equal(a.acquire(),null);
 next.release();
});

test('closing one process releases only its own tickets and fences its previous starts',t=>{
 const {client}=fixture(t);
 const a=client(2),b=client(2),c=client(2);
 const old=a.acquire();
 const active=b.acquire();
 assert.equal(c.acquire(),null);
 a.close();
 assert.ok(c.acquire().valid());
 assert.equal(a.acquire(),null);
 assert.equal(old.valid(),false);
 assert.equal(active.valid(),true);
});

test('slow launches renew their reservation and conflicting limits fail closed',t=>{
 t.mock.timers.enable({apis:['Date','setInterval']});
 const {client}=fixture(t);
 const a=client(),b=client();
 const lease=a.acquire();
 for(let i=0;i<7;i++)t.mock.timers.tick(7500);
 assert.ok(lease.valid());
 assert.throws(()=>client(2).acquire(),/Conflicting/);
 assert.equal(b.acquire(),null);
 lease.release();
 assert.ok(b.acquire().valid());
});

test('a waiting client polls under a concurrent writer without bypassing the FIFO',t=>{
 const {client,file}=fixture(t);
 const [a,b,c]=[client(),client(),client()];
 const active=a.acquire();
 assert.equal(b.acquire(),null);
 assert.equal(c.acquire(),null);
 const writer=new DatabaseSync(file);
 try {
  writer.exec('BEGIN IMMEDIATE');
  // An uncommitted change must neither grant the slot nor delay the read-only poll.
  writer.exec('DELETE FROM start_tickets WHERE active=1');
  const normalWait=b.retryMs;
  assert.equal(b.acquire(),null);
  assert.equal(b.retryMs,normalWait);
  assert.equal(c.acquire(),null);
 } finally {writer.close();}
 active.release();
 assert.equal(c.acquire(),null);
 assert.ok(b.acquire().valid());
});

test('independent processes share a strict launch bound',()=>{
 const result=JSON.parse(execFileSync(process.execPath,[join(import.meta.dirname,'start-pool.bench.mjs'),'6','2','18'],
  {timeout:15000,encoding:'utf8'}));
 assert.equal(result.clients,6);
 assert.equal(result.workers,6);
 assert.equal(result.launches,18);
 assert.ok(result.peak>=1&&result.peak<=2);
});

test('blocked dispatch preserves the original session, handles a busy pool and wakes on its own',async t=>{
 const {dir,file,client}=fixture(t);
 process.env.HERALD_DATA=dir;
 process.env.HERALD_KEY=join(dir,'key');
 process.env.HERALD_PROFILE=JSON.stringify({extensions:[],scheduler:{startPool:{file,slots:1}}});
 writeFileSync(process.env.HERALD_KEY,randomBytes(32));
 const {db,now}=await import('../core/store.ts');
 const {dispatchPoolStatus,dispatchPass,running}=await import('../core/tasks/scheduler.ts');
 const other=client();
 const lease=other.acquire();
 const lock=new DatabaseSync(file);
 t.mock.timers.enable({apis:['setTimeout']});
 try{
  running.set('busy',{sessionKey:'shared'});
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key)
   VALUES('pending','private','task','prompt','queued','work','{"webThread":"chat"}',?,?,'shared')`).run(now(),now());
  lock.exec('BEGIN IMMEDIATE');
  await dispatchPass();
  assert.equal(dispatchPoolStatus(),'waiting');
  lock.exec('ROLLBACK');
  await dispatchPass();
  assert.equal(dispatchPoolStatus(),'waiting');
  const read=()=>db.prepare("SELECT session_key FROM tasks WHERE id='pending'").get().session_key;
  assert.equal(read(),'shared');
  lease.release();
  t.mock.timers.tick(250);
  await tick();await tick();
  assert.match(read(),/^shared~p/);
  assert.equal(dispatchPoolStatus(),'ready');
  assert.ok(other.acquire().valid());
 }finally{lock.close();running.clear();db.close();}
});

test('running workers retain capacity across launch release, restart, and expired launch leases',async t=>{
 t.mock.timers.enable({apis:['Date']});
 const {file,client}=fixture(t);
 const live=new Set();
 const settings={file,slots:2,maxWorkers:2};
 assert.throws(()=>startPool({...settings,maxWorkers:0}),/maxWorkers/);
 const peers=Array.from({length:3},()=>startPool(settings,async()=>live));
 t.after(()=>peers.forEach(p=>p.close()));
 const [a,b,c]=peers;
 const first=a.acquire();
 live.add(first.workerSlot);
 first.release();
 const second=a.acquire();
 live.add(second.workerSlot);
 assert.throws(()=>client(2).acquire(),/maxWorkers/);
 a.close();
 assert.equal(second.valid(),false);
 assert.equal(b.acquire(),null);
 assert.equal(b.atCapacity,true);
 assert.equal(await b.refresh(),false);
 assert.equal(c.acquire(),null);
 assert.equal(c.refresh(),undefined);
 live.delete(first.workerSlot);
 t.mock.timers.tick(1001);
 assert.equal(b.acquire(),null);
 assert.equal(await b.refresh(),true);
 assert.equal(c.acquire(),null);
 const launch=b.acquire();
 assert.ok(launch.valid());
 live.add(launch.workerSlot);
 t.mock.timers.tick(30001);
 assert.equal(launch.valid(),false);
 assert.equal(c.acquire(),null);
 assert.equal(await c.refresh(),false);
 live.delete(launch.workerSlot);
 t.mock.timers.tick(1001);
 assert.equal(c.acquire(),null);
 assert.equal(await c.refresh(),true);
 assert.ok(c.acquire().valid());
});

test('inventory failures preserve capacity and in-flight starts survive a concurrent refresh',async t=>{
 t.mock.timers.enable({apis:['Date']});
 const {file}=fixture(t);
 const gate=Promise.withResolvers();
 let unavailable=true;
 const p=startPool({file,slots:3,maxWorkers:2},async()=>{
  if(unavailable)throw Error('inventory offline');
  return gate.promise;
 });
 t.after(()=>p.close());
 const running=p.acquire(),starting=p.acquire();
 running.release();
 assert.equal(p.acquire(),null);
 await assert.rejects(p.refresh(),/offline/);
 unavailable=false;
 t.mock.timers.tick(1001);
 assert.equal(p.acquire(),null);
 const refresh=p.refresh();
 starting.release();
 gate.resolve(new Set());
 assert.equal(await refresh,true);
 const replacement=p.acquire();
 assert.ok(replacement.valid());
 assert.equal(p.acquire(),null);
 assert.equal(p.atCapacity,true);
 replacement.release();
});

test('cross-process limits cover the whole simulated worker lifetime',()=>{
 const result=JSON.parse(execFileSync(process.execPath,[join(import.meta.dirname,'start-pool.bench.mjs'),'6','2','12','3'],
  {timeout:20000,encoding:'utf8'}));
 assert.equal(result.launches,12);
 assert.ok(result.peak>=1&&result.peak<=2);
 assert.ok(result.workerPeak>=1&&result.workerPeak<=3);
});
