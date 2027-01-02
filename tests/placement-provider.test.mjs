import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {closePlacementProvider,getPlacementProvider,selectPlacementProvider,reservePlacement,placementMounts,workerArgs,isRemoteWorker} from '../core/tasks/placement-provider.ts';

const root=mkdtempSync(join(tmpdir(),'placement-'));
process.env.HERALD_DATA=root;
process.env.HERALD_KEY=join(root,'key');
const startPool={file:join(root,'local.sqlite'),slots:2,maxWorkers:1};
process.env.HERALD_PROFILE=JSON.stringify({extensions:[],scheduler:{startPool}});
writeFileSync(process.env.HERALD_KEY,randomBytes(32));
const {db,supportsSdk,workerExecArgs}=await import('../core/sdk.ts');
const {needsRestart}=await import('../core/extension-start.ts');
const settings={placementProvider:'demo',startPool};
test.after(()=>{closePlacementProvider();db.close();rmSync(root,{recursive:true,force:true});});

test('only the configured extension can place work; changes require restart',async t=>{
 const {readExtension}=await import('../core/extension-loader.ts');
 const dir=join(root,'demo');
 mkdirSync(dir);
 writeFileSync(join(dir,'extension.json'),JSON.stringify({name:'demo',version:'1.0.0',description:'Example placement',herald:'>=0.2',requiresSdk:['worker.placement']}));
 writeFileSync(join(dir,'index.mjs'),`
  import {defineExtension} from '@herald/sdk';
  import {createWorkerPool} from '@herald/sdk/tasks';
  const pool=createWorkerPool({file:${JSON.stringify(join(root,'remote.sqlite'))},slots:1});
  class Offer {
   nodeId='west';
   image='sha256:'+'a'.repeat(64);
   lease=pool.acquire();
   mapSource({target}) {return target==='/session'&&this.nodeId==='west'?'/volume/session':undefined;}
  }
  export default defineExtension({workerPlacement:{
   ready:(space,harness)=>space==='team'&&harness==='review',
   async acquire(){return new Offer();},
   hasNode:id=>id==='west',
   connection:async id=>({context:'pool-'+id}),
   close(){pool.close();},
  }});
 `);
 const ext=await readExtension(dir);
 const closed=t.mock.method(ext.workerPlacement,'close');
 t.after(()=>closePlacementProvider());
 assert.equal(supportsSdk('worker.placement'),true);
 selectPlacementProvider({},[ext]);
 assert.equal(getPlacementProvider(),undefined);
 assert.throws(()=>selectPlacementProvider(settings,[]),/loaded/);
 assert.throws(()=>selectPlacementProvider({remoteNodes:[{}]},[]),/provider/);
 assert.throws(()=>selectPlacementProvider({placementProvider:'demo'},[ext]),/maxWorkers/);
 assert.equal(getPlacementProvider(),undefined);
 selectPlacementProvider(settings,[ext]);
 const provider=getPlacementProvider();
 assert.equal(provider,ext.workerPlacement);
 assert.ok(needsRestart(ext,true));
 assert.ok(needsRestart(ext,false));
 assert.equal(provider.ready('team','review',()=>{}),true);
 const offer=await reservePlacement(provider,'team','review',()=>{});
 assert.equal(offer.space,'team');
 assert.equal(offer.harness,'review');
 assert.deepEqual(placementMounts(['run','--read-only','-v','/local:/session:ro'],offer,[]),
  ['run','--read-only','--mount','type=bind,src=/volume/session,dst=/session,readonly']);
 assert.throws(()=>placementMounts(['-v','/local:/workspace:rw'],offer,[]),/unavailable/);
 assert.throws(()=>placementMounts(['-v','/local:/session:ro'],{mapSource:()=>'/path,other'},[]));
 offer.lease.release();
 const name='hw-west--job-1';
 assert.deepEqual(await workerExecArgs(name,['id']),['--context','pool-west','exec','-u','10001:10001',name,'id']);
 assert.deepEqual(await workerArgs('local',['logs','local']),['logs','local']);
 await assert.rejects(workerArgs('hw-absent--job-1',[]),/unavailable/);
 closePlacementProvider();
 assert.equal(closed.mock.callCount(),1);
 assert.equal(isRemoteWorker(name),true);
 await assert.rejects(workerArgs(name,['wait',name]),/unavailable/);
});

test('an invalid or expired offer releases its lease before a launch',async()=>{
 let releases=0;
 const lease={valid:()=>true,release:()=>releases++};
 const offer={lease,nodeId:'east',image:'sha256:'+'b'.repeat(64),mapSource:()=>undefined};
 for(const bad of [{nodeId:'-bad'},{image:'latest'},{nodeId:'west'},{lease:{...lease,workerSlot:'-'.repeat(36)}},{lease:{...lease,valid:()=>false}}]){
  const provider={hasNode:id=>id==='east',acquire:async()=>({...offer,...bad})};
  await assert.rejects(reservePlacement(provider,'team','sample',()=>{}),/Invalid/);
 }
 assert.equal(releases,5);
});

test('provider cleanup failures cannot turn a started worker into a failed attempt',async t=>{
 const {withdrawPlacement,placementHealth}=await import('../core/tasks/placement-provider.ts');
 const lease={held:true,valid(){return this.held;},release(){this.held=false;throw Error('cleanup');}};
 const provider={
  ready:()=>true,hasNode:()=>true,connection:async()=>({context:'demo'}),
  acquire:async()=>({nodeId:'node',image:'sha256:'+'a'.repeat(64),lease,mapSource:()=>undefined}),
  health(){throw Error('inventory');},withdraw(){throw Error('withdraw');},close(){throw Error('close');},
 };
 const log=t.mock.method(console,'error',()=>{});
 t.after(()=>closePlacementProvider());
 selectPlacementProvider(settings,[{name:'demo',workerPlacement:provider}]);
 const offer=await reservePlacement(provider,'team','sample',()=>{});
 assert.equal(offer.lease.valid(),true);
 withdrawPlacement();
 assert.equal(placementHealth()[0].state,'unavailable');
 await Promise.resolve().finally(offer.lease.release);
 assert.equal(lease.held,false);
 closePlacementProvider();
 assert.equal(log.mock.callCount(),3);
});

test('a full route cannot stall another space and cancellation during reservation wins',async t=>{
 const {createWorkerPool}=await import('../core/sdk/tasks.ts');
 const {harnesses}=await import('../core/harness.ts');
 const {dispatchPass}=await import('../core/tasks/dispatch.ts');
 const local=createWorkerPool(startPool);
 const held=local.acquire();
 t.after(()=>{closePlacementProvider();held.release();local.close();harnesses.delete('sample');});
 harnesses.set('sample',{id:'sample',label:'Sample',dir:root,ready:()=>({ok:true}),
  launch:{where:'container',runner:'run.mjs'},hasSession:()=>false,mcpTransports:[]});
 const origin=JSON.stringify({executor:'sample',platform:'example',chatId:'room',senderId:'member'});
 for(const [i,space] of ['private','first','first','second'].entries()){
  db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,'company',1)").run(space,space);
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,mode,status,origin,created,updated) VALUES(?,?,'Example','test','qa','queued',?,?,?)")
   .run('job'+i,space,origin,i,i);
 }
 const probes=[];
 let releases=0;
 const workerPlacement={
  ready:()=>true,hasNode:()=>true,connection:async()=>({context:'demo'}),
  async acquire(space){
   probes.push(space);
   if(space==='first')return;
   db.prepare("UPDATE tasks SET status='cancelled' WHERE space_id=?").run(space);
   return {nodeId:'west',image:'sha256:'+'a'.repeat(64),mapSource:()=>undefined,
    lease:{valid:()=>true,release:()=>releases++}};
  },
 };
 selectPlacementProvider(settings,[{name:'demo',workerPlacement}]);
 await dispatchPass();
 assert.deepEqual(probes,['first','second']);
 assert.equal(releases,1);
 assert.equal(db.prepare("SELECT count(*) AS n FROM tasks WHERE status='queued' AND attempts=0").get().n,3);
});
