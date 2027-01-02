import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {startPool} from '../core/tasks/start-pool.ts';

test('capacity checks leave a cancelled or waiting turn untouched and retry an unavailable inventory',async t=>{
 const root=mkdtempSync(join(tmpdir(),'worker-dispatch-'));
 const settings={file:join(root,'pool.sqlite'),slots:2,maxWorkers:1};
 const peer=startPool(settings);
 const lease=peer.acquire();
 lease.release();
 const path=process.env.PATH;
 process.env.HERALD_DATA=root;
 process.env.HERALD_KEY=join(root,'key');
 process.env.HERALD_PROFILE=JSON.stringify({extensions:[],scheduler:{startPool:settings}});
 writeFileSync(process.env.HERALD_KEY,randomBytes(32));
 const {db,now}=await import('../core/store.ts');
 const {dispatchPass,dispatchPoolStatus,running}=await import('../core/tasks/scheduler.ts');
 t.after(()=>{
  process.env.PATH=path;
  running.clear();
  db.close();
  peer.close();
  rmSync(root,{recursive:true,force:true});
 });
 process.env.PATH=root;
 const docker=command=>writeFileSync(join(root,'docker'),'#!/bin/sh\n'+command+'\n',{mode:0o700});
 t.mock.timers.enable({apis:['Date','setTimeout']});
 running.set('busy',{sessionKey:'thread'});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key)
  VALUES('turn','private','title','prompt','queued','work','{"webThread":"thread"}',?,?,'thread')`).run(now(),now());
 const row=()=>({...db.prepare("SELECT status,session_key,attempts FROM tasks WHERE id='turn'").get()});
 docker('exit 1');
 await dispatchPass();
 assert.equal(dispatchPoolStatus(),'unavailable');
 assert.deepEqual(row(),{status:'queued',session_key:'thread',attempts:0});
 t.mock.timers.tick(1001);
 docker('echo "'+lease.workerSlot+' running"');
 await dispatchPass();
 assert.equal(dispatchPoolStatus(),'capacity');
 assert.deepEqual(row(),{status:'queued',session_key:'thread',attempts:0});
 // Move Date without firing the next admission timer.
 t.mock.timers.setTime(Date.now()+1001);
 docker('exit 0');
 const pending=dispatchPass();
 db.exec("UPDATE tasks SET status='cancelled' WHERE id='turn'");
 await pending;
 assert.deepEqual(row(),{status:'cancelled',session_key:'thread',attempts:0});
 assert.equal(dispatchPoolStatus(),'ready');
 assert.ok(peer.acquire()?.valid());
});
