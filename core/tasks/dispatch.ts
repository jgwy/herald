import {t as tr} from '../i18n/server.ts';
// The in-process scheduler: kick() asks for a pass, dispatchPass()/pickNext() choose what may start now, armWake()
// sets the timer for the next scheduled wake. Part of the scheduler facade (scheduler.ts).
import {profile} from '../profile.mjs';
import {collabSettings, db, event, now} from '../store.ts';
import {armWakeTimer} from './longwake.ts';
import {randomBytes} from 'node:crypto';
import {compacting, maintenance, running, isDraining} from './lifecycle.ts';
import {startTask,overflowHarness} from './start.ts';
import {getPlacementProvider,isRemoteWorker,reservePlacement,withdrawPlacement,type Placement} from './placement-provider.ts';
import {startPool,type StartLease} from './start-pool.ts';
// ---------- scheduler ----------
// One in-process scheduler for all scenes. kick() runs a pass soon (calls coalesce); after each pass a timer is set for
// the next scheduled wake. A pass starts every task it may start right now: live
// messages first (oldest first, across scenes), a busy conversation's new message in a fork of it, and background
// knowledge work in at most one slot while one stays free for live messages. Starting is not awaited in the pass:
// each start holds a placeholder in `running`, so capacity and busy conversations are counted from the first moment.
let passPending=false,passRunning=false,passAgain=false,wakeTimer:NodeJS.Timeout|null=null;
const launching=new Set<Promise<boolean>>();
export function settleLaunches(){return Promise.allSettled([...launching]);}
export const cooldown=new Map<string,number>();
export function kick(){
 if(passPending)return;
 passPending=true;
 setImmediate(()=>{passPending=false;void dispatchPass();});
}
// Someone is waiting for this answer right now: a person's message in a chat (not overheard, not from a bot), a CLI
// request or a dashboard task. Scheduled wakes, knowledge work and bot messages are not interactive.
export function interactive(x:any){
 if(x.mode==='distill'||x.status!=='queued')return false;
 let o:any={};
 try{o=JSON.parse(x.origin||'{}');}catch{}
 return !o.implicit&&(!!o.cli||o.platform==='dashboard'||o.platform==='web'||(!!o.chatId&&o.senderType!=='app'));
}
// Avoid materializing prompt, result and attachment columns for the entire backlog.
// Merge the already ordered queue with only the scheduled rows that are due.
// An OR query would spool every queued origin into a temporary sort before
// yielding even one row. The rowid tie-breaker is common to both streams.
const candidates=db.prepare(`SELECT created,rowid,id,mode,status,session_key,attempts,updated,next_wake,origin,space_id,container
 FROM tasks INDEXED BY tasks_queued_created WHERE status='queued'
 UNION ALL
 SELECT created,rowid,id,mode,status,session_key,attempts,updated,next_wake,NULL,space_id,container
 FROM tasks WHERE status='scheduled' AND next_wake<=?
 ORDER BY created,rowid`);
const byId=db.prepare('SELECT * FROM tasks WHERE id=?');

function candidate(skip:Set<string>,accept?:(x:any)=>boolean){
 const max=collabSettings().maxParallel;
 const active=running.size+compacting.size;
 if(active>max)return null;
 const reserveOnly=active>=max;
 const busyKeys=new Set<string>();
 let background=compacting.size>0;
 for(const worker of running.values()){
  if(worker.sessionKey)busyKeys.add(worker.sessionKey);
  if(worker.background)background=true;
 }
 for(const comp of compacting.values()){
  if(comp.sessionKey)busyKeys.add(comp.sessionKey);
 }
 const at=Date.now();
 for(const [id,until] of cooldown)if(until<=at)cooldown.delete(id);
 let fork:string|undefined,distill:string|undefined,selected:string|undefined;
 for(const x of candidates.iterate(now()) as Iterable<any>){
  if(isRemoteWorker(x.container)||running.has(x.id)||skip.has(x.id)||cooldown.has(x.id))continue;
  if(reserveOnly&&!interactive(x))continue;
  if(accept&&!accept(x))continue;
  const free=!busyKeys.has(x.session_key||x.id);
  if(x.mode==='distill'){
   if(free&&!background&&active<max-1)distill??=x.id;
  }else if(free){
   selected=x.id;
   break;
  }else if(!fork&&x.status==='queued'&&x.session_key&&!x.attempts&&!compacting.has(x.session_key)){
   let o;
   try{o=JSON.parse(x.origin||'{}');}catch{continue;}
   if(o?.chatId||o?.webThread)fork=x.id;
  }
 }
 const id=selected||fork||distill;
 return id?{id,fork:id===fork}:null;
}
function claim({id,fork}:{id:string;fork:boolean}){
 const task:any=byId.get(id);
 if(task&&fork){
  task.session_key+=`~p${randomBytes(3).toString('hex')}`;
  db.prepare('UPDATE tasks SET session_key=? WHERE id=?').run(task.session_key,id);
 }
 return task||null;
}

export function pickNext(skip:Set<string>){
 const next=candidate(skip);
 return next?claim(next):null;
}

const limits=profile.scheduler||{};
function limit(name:string, fallback:number) {
 const value=limits[name]??fallback;
 if(!Number.isSafeInteger(value)||value<0)throw Error('Invalid scheduler.'+name);
 return value;
}
const reserveMiB=limit('minFreeMiB',0);
const maxStarting=limit('maxStarting',0);
const pool=limits.startPool===undefined?undefined:startPool(limits.startPool);
if(pool)process.once('exit',pool.close);
let poolError=false;
export function dispatchPoolStatus(){
 return !pool?'disabled':poolError?'unavailable':pool.atCapacity?'capacity':pool.retryMs?'waiting':'ready';
}
let pressure=false;
export function dispatchPaused() { return pressure; }
export async function dispatchPass(){
 // An unrefed capacity or maintenance retry can outlive service shutdown.
 if(!db.isOpen)return;
 if(passRunning){passAgain=true;return;}
 passRunning=true;
 let waiting=false,retryPool=false;
 try{
  const tried=new Set<string>();
  const exhausted=new Set<string>();
  pressure=false;
  while(!maintenance&&!isDraining()){
   // Wait before mutating any queue row, including a busy session's fork.
   if(maxStarting && [...running.values()].filter(p=>p.starting).length>=maxStarting)break;
   if(reserveMiB && process.availableMemory()<reserveMiB*1024**2){
    pressure=true;
    break;
   }
   let next=candidate(tried);
   if(!next)break;
   let lease:StartLease|undefined;
   let placement:Placement|undefined;
   if(pool){
    try{
     lease=pool.acquire()??undefined;
     const refresh=pool.refresh();
     // Re-select after I/O. A task may be cancelled or enter maintenance
     // while the container inventory is being read.
     if(refresh && await refresh){poolError=false;continue;}
     poolError=false;
    }
    catch{
     if(!poolError)event('error',tr('Worker admission unavailable. Check the pool file, limits and Docker service.',
      '任务调度暂时不可用，请检查共享文件、并发额度和 Docker 服务。'));
     poolError=retryPool=true;
     break;
    }
    const placementProvider=getPlacementProvider();
    if(!lease&&pool.atCapacity&&placementProvider){
     // A local-only head must not stall unrelated, eligible conversations.
     const routes=new Map<string,{space:string,harness:string,key:string}>();
     const eligible=(x:any)=>{
      if(x.space_id==='private'||x.mode==='distill')return false;
      const harness=overflowHarness(byId.get(x.id));
      if(!harness)return false;
      const key=JSON.stringify([x.space_id,harness]);
      if(exhausted.has(key)||placementProvider.ready(x.space_id,harness,kick)!==true)return false;
      routes.set(x.id,{space:x.space_id,harness,key});
      return true;
     };
     try{
      // Readiness is advisory. Losing the last slot on one route must
      // not block independent routes, or spin on other tasks in that queue.
      while(!maintenance&&!isDraining()&&(next=candidate(tried,eligible))){
       const route=routes.get(next.id)!;
       placement=await reservePlacement(placementProvider,route.space,route.harness,kick);
       if(placement)break;
       exhausted.add(route.key);
      }
      if(!next||!placement){waiting=true;break;}
     }
     catch{
      if(!poolError)event('error',tr('Worker placement is unavailable.','无法预留执行节点。'));
      poolError=retryPool=true;
      break;
     }
     // Never replay an old queue snapshot after a remote preflight.
     const current=candidate(tried,x=>x.id===next!.id);
     if(maintenance||isDraining()||current?.id!==next.id||current.fork!==next.fork||
        (reserveMiB&&process.availableMemory()<reserveMiB*1024**2)){
      placement.lease.release();
      continue;
     }
     lease=placement.lease;
     pool.withdraw();
     withdrawPlacement();
    }
    if(!lease){waiting=true;break;}
   }
   if(isDraining()){lease?.release(); break;}
   let t;
   try{t=claim(next);}catch(e){lease?.release();throw e;}
   if(!t){lease?.release();break;}
   tried.add(t.id);
   const start=startTask(t.space_id,t,lease,placement);
   launching.add(start);
   void start.finally(()=>{launching.delete(start);lease?.release();}).then(started=>{if(started && (maxStarting||pool))kick();}).catch(e=>{
    running.delete(t.id);
    cooldown.set(t.id,Date.now()+30000);
    kick();
    console.error('[startTask]',t.id,String(e?.message||e).slice(0,300));
   });
  }
 }catch(e:any){event('error',tr("Scheduling failed: ", "调度失败：")+String(e?.message||e).slice(0,200));}
 finally{
  if(!waiting)pool?.withdraw();
  if(!waiting||!pool?.atCapacity)withdrawPlacement();
  passRunning=false;
  if(passAgain){passAgain=false;kick();}
  // A kick received during a backup cannot be the last chance to dispatch queued work.
  if(db.isOpen)armWake(retryPool||maintenance||isDraining());
 }
}
export function armWake(retryPool=false){
 if(wakeTimer){clearTimeout(wakeTimer);wakeTimer=null;}
 // Precision wake timer for scheduled tasks; a 5s floor on already-due rows avoids spinning when capacity is full.
 armWakeTimer(kick,{minDueDelayMs:5000});
 let retry:number|null=null;
 if(pressure||retryPool){
  retry=5000+Math.floor(Math.random()*1000);
 }else if(pool?.retryMs){
  retry=pool.retryMs+Math.floor(Math.random()*25);
 }else if(cooldown.size>0){
  let earliest=Infinity;
  for(const until of cooldown.values())if(until<earliest)earliest=until;
  if(Number.isFinite(earliest))retry=Math.max(250,Math.min(60000,earliest-Date.now()+25));
 }
 if(retry!==null){
  wakeTimer=setTimeout(kick,retry);
  wakeTimer.unref();
 }
}
