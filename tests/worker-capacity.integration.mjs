// Requires an existing local image containing node. No mounts or network access.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startPool,WORKER_SLOT} from '../core/tasks/start-pool.ts';

const image=process.argv[2];
if(!image||image.startsWith('-'))throw Error('Expected a local worker image');
const dir=mkdtempSync(join(tmpdir(),'worker-capacity-'));
const settings={file:join(dir,'pool.sqlite'),slots:1,maxWorkers:2};
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',timeout:15000}).trim();
const ids=new Set();
const owner=startPool(settings),peer=startPool(settings);
function launch(pool){
 const lease=pool.acquire();
 assert.ok(lease?.valid());
 try {
  const id=docker('run','--pull=never','-d','--network','none','--read-only','--cap-drop','ALL',
   '--user','10001:10001','--memory','128m','--security-opt','no-new-privileges',
   '--label',WORKER_SLOT+'='+lease.workerSlot,'--entrypoint','node',image,'-e','setTimeout(()=>{},60000)');
  ids.add(id);
  assert.equal(docker('inspect','--format','{{.State.Running}}',id),'true');
  return id;
 }finally{lease.release();}
}
try {
 const first=launch(owner);
 launch(peer);
 owner.close();
 assert.equal(peer.acquire(),null);
 assert.ok(peer.atCapacity);
 assert.equal(await peer.refresh(),false);
 // Retain the exited container just like a detached worker waiting for log collection.
 docker('stop','-t','1',first);
 await wait(520);
 assert.equal(peer.acquire(),null);
 assert.equal(await peer.refresh(),true);
 launch(peer);
 assert.equal(peer.acquire(),null);
 console.log('Worker limit held across service exit, Docker stop and replacement');
}finally{
 owner.close();
 peer.close();
 for(const id of ids)docker('rm','-f',id);
 rmSync(dir,{recursive:true,force:true});
}
