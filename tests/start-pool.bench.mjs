// Measure launch contention across control processes without starting containers.
// Up to sixteen OS processes share an isolated local file. Each client owns an
// independent connection, FIFO position and lease, even in larger samples.
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync,readdirSync,writeFileSync,unlinkSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startPool} from '../core/tasks/start-pool.ts';

const clients=Number(process.argv[2]??10),slots=Number(process.argv[3]??2);
const launches=Number(process.argv[4]??clients);
const maxWorkers=process.argv[5]===undefined?undefined:Number(process.argv[5]);
if(maxWorkers!==undefined&&(!Number.isSafeInteger(maxWorkers)||maxWorkers<1))throw Error('Invalid maxWorkers');
if(!Number.isInteger(clients)||clients<1||clients>300||!Number.isInteger(slots)||slots<1||
   !Number.isInteger(launches)||launches<clients||launches>3000)
 throw Error('Usage: node tests/start-pool.bench.mjs [clients 1-300] [slots] [launches clients-3000] [maxWorkers]');
const file=process.env.POOL_BENCH_FILE;
if(process.send && file){
 const run=async(_,i)=>{
  const active=join(dirname(file),'active');
  const pool=startPool({file,slots,maxWorkers},async()=>new Set(readdirSync(active)));
  try{
   const spans=[];
   for(let j=i;j<launches;j+=clients){
    let lease;
    while(!(lease=pool.acquire())){
     if(await pool.refresh())continue;
     await wait(pool.retryMs+Math.random()*25);
    }
    const start=performance.timeOrigin+performance.now();
    await wait(50);
    const marker=lease.workerSlot&&join(active,lease.workerSlot);
    if(marker)writeFileSync(marker,'');
    const end=performance.timeOrigin+performance.now();
    if(!lease.valid())throw Error('Expired reservation');
    lease.release();
    if(marker)await wait(150);
    const stopped=performance.timeOrigin+performance.now();
    if(marker)unlinkSync(marker);
    spans.push({start,end,stopped});
   }
   return spans;
  }finally{pool.close();}
 };
 process.once('message',async()=>process.send((await Promise.all(Array.from({length:clients},run))).flat()));
 process.send('ready');
}else{
 const dir=mkdtempSync(join(tmpdir(),'pool-bench-'));
 if(maxWorkers)mkdirSync(join(dir,'active'));
 const children=[];
 const workers=Math.min(launches>clients?16:10,clients);
 try{
  let ready=0,epoch;
  const samples=await Promise.all(Array.from({length:workers},(_,i)=>new Promise((resolve,reject)=>{
   const count=Math.ceil((clients-i)/workers);
   const child=fork(import.meta.filename,[String(count),String(slots),String(Math.ceil((launches-i)/workers)),...(maxWorkers?[String(maxWorkers)]:[])],{env:{POOL_BENCH_FILE:join(dir,'slots.db')},execArgv:[]});
   children.push(child);
   child.on('error',reject);
   child.on('exit',()=>reject(Error('Worker exited before reporting')));
   child.on('message',message=>{
    if(message!=='ready')return resolve(message);
    if(++ready===workers){
     epoch=performance.timeOrigin+performance.now();
     for(const worker of children)worker.send('start');
    }
   });
  })));
  const rows=samples.flat().sort((a,b)=>a.start-b.start);
  function peakUntil(key){
   const events=rows.flatMap(r=>[[r.start,1],[r[key],-1]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
   let active=0,peak=0;
   for(const [,delta] of events){active+=delta;peak=Math.max(peak,active);}
   return peak;
  }
  const peak=peakUntil('end'),workerPeak=maxWorkers?peakUntil('stopped'):undefined;
  if(peak>slots||rows.length!==launches||(maxWorkers&&workerPeak>maxWorkers))throw Error('Pool bound violated');
  console.log(JSON.stringify({workers,clients,launches,slots,peak,maxWorkers,workerPeak,
   p95WaitMs:Math.round(rows[Math.ceil(launches*.95)-1].start-epoch),
   durationMs:Math.round(Math.max(...rows.map(r=>maxWorkers?r.stopped:r.end))-epoch)}));
 }finally{
  for(const child of children)if(child.connected)child.disconnect();
  rmSync(dir,{recursive:true,force:true});
 }
}
