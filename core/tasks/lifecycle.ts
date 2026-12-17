// Task lifecycle around the runs: create a task (taskCreate), prepare a scene (spaceInit), stop a run (stopTask), clear
// leftovers, and after a restart adopt live executors or requeue/block the rest (recoverTasks, adopt, adoptContainer).
// Part of the scheduler facade (scheduler.ts).
import {event} from '../store.ts';
import {sessionKeyFor} from '../conversation/collab.ts';
import {EventEmitter} from 'node:events';
import {recoveryAction} from './liveness.ts';
import {chmodSync, chownSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import {db, now, root} from '../store.ts';
import {allHarnesses, harnessOf} from '../harness.ts';
import {ensureChamber} from './longwake.ts';
import {execFile} from 'node:child_process';
import {join, resolve} from 'node:path';
import {sessionKeyOf} from '../container/files.ts';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {activeCliTier} from '../access/who.ts';
import {CLI_LIMIT_MS, armCliLimit} from './container-env.ts';
import {kick} from './dispatch.ts';
import {driverExited, startPatrol, watchContainer} from './runs.ts';
export const exec=promisify(execFile);
// Tasks being started or running, by task id (plus 'compact:<session>' for idle compactions). Entries: the executor
// process, an adopted driver after a restart, or a {starting:true} placeholder while the container is prepared.
export const running=new Map<string,any>();
// Task status: awaiting_approval → queued (runnable now) → running → complete | blocked | paused | cancelled.
// scheduled = asleep until next_wake (a follow-up the task booked, or a usage-limit retry).

export const brokerURL=`http://${process.env.HERALD_BROKER_HOST||'172.30.77.1'}:18761`;
export let maintenance=false;
export const hasActiveWorkers=()=>running.size>0;
export async function quiescent<T>(fn:()=>Promise<T>):Promise<T>{
 if(maintenance||hasActiveWorkers())throw Object.assign(new Error('执行或上下文整理仍在进行，请稍后备份'),{statusCode:409});
 maintenance=true;
 try{return await fn();}finally{maintenance=false;}
}

const SQL_INSERT_TASK='INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved,session_key,executor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
export async function taskCreate(space:string,title:string,prompt:string,mode:string,origin:any,approved:boolean,sessionKey?:string|null){
 if(origin.cliUser&&!activeCliTier(origin.cliUser))throw Object.assign(new Error('命令行账号已停用'),{statusCode:403});
 const id=randomUUID();
 db.prepare(SQL_INSERT_TASK).run(
  id,space,title,prompt,approved?'queued':'awaiting_approval',mode,JSON.stringify(origin),
  now(),now(),approved?now():null,sessionKey||sessionKeyFor(space,origin,id),'',
 );
 event('task',approved?'任务已加入队列':'新请求等待本人批准',space,id);
 if(approved)await spaceInit(space);
 return id;
}
// Scene folders (made once per process); then a scheduler pass, since whatever called this may have made work runnable.
const initialized=new Set<string>();
export async function spaceInit(id:string){
 if(id==='shared')return;
 if(!initialized.has(id)){
  const path=join(root,'spaces',id);
  for(const dir of ['workspace','sessions']){
   mkdirSync(join(path,dir),{recursive:true,mode:0o750});
   try{
    chownSync(join(path,dir),10001,10001);
    if(dir==='workspace')chmodSync(join(path,dir),0o770);
   }catch{/* Deployment pre-creates ownership; no privilege escalation from the service. */}
  }
  initialized.add(id);
 }
 kick();
}
// Earlier versions ran a cryo daemon per scene that woke a dispatch script by file events and polled every 1–5 minutes.
// Any such per-scene daemon is stopped; messages are dispatched in process. Long-term wakes (30+ minutes ahead) use one
// Cryochamber (chambers/longterm, see longwake.ts), which is left running.
function perSceneChambers(chambers:string){
 try{return readdirSync(chambers).filter(x=>x!=='longterm');}catch{return [];}
}
export function retireCryo(){
 const chambers=join(root,'chambers');
 for(const id of perSceneChambers(chambers)){
  try{
   const pid=JSON.parse(readFileSync(join(chambers,id,'timer.json'),'utf8')).pid;
   if(pid&&readFileSync(`/proc/${pid}/cmdline`,'utf8').includes('cryo'))process.kill(pid,'SIGTERM');
  }catch{/* Not running. */}
 }
}
// How long a host driver gets to exit after SIGTERM before its process group is killed.
const HOST_STOP_GRACE_MS=20000;
export async function stopTask(id:string){
 const t:any=db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 if(!t)return;
 // In-flight calls may finish during shutdown. A later attempt can already have its own token by then.
 const tokens=db.prepare('SELECT token FROM worker_tokens WHERE task_id=?').all(id);
 const p=running.get(id);
 if(p?.taskId===id&&harnessOf(p.executor)?.launch.where==='host'){
  p.kill('SIGTERM');
  await Promise.race([
   new Promise(resolve=>p.once('close',resolve)),
   new Promise(resolve=>setTimeout(resolve,HOST_STOP_GRACE_MS)),
  ]);
  if(p.exitCode===null){try{process.kill(-p.pid,'SIGKILL');}catch{}}
 }
 if(t.container){try{await exec('docker',['stop','--time','15',t.container]);}catch{}}
 // Containers of container harnesses run without --rm (their logs are read after exit): one nobody watches goes now.
 if(t.container&&!running.has(id))await exec('docker',['rm','-f',t.container]).catch(()=>{});
 for(const row of tokens)db.prepare('DELETE FROM worker_tokens WHERE token=?').run(row.token);
}
// Credential folders (/dev/shm) and helper staging folders (control/staging) left by Claude drivers, lark-cli and CLI
// helper runs of an earlier server process that was killed mid-run. Whatever used them died with that process, so
// anything older than this process goes.
const serverStarted=Date.now()-process.uptime()*1000;
export function sweepLeftovers(){
 const sweep=(dir:string,match:RegExp)=>{
  try{
   for(const f of readdirSync(dir)){
    if(!match.test(f)||f.endsWith('.pid'))continue;
    const p=join(dir,f);
    if(statSync(p).ctimeMs>=serverStarted)continue;
    // A Claude driver keeps running across restarts: its folder stays while the pid beside it is alive.
    try{if(driverAlive(Number(readFileSync(p+'.pid','utf8'))))continue;}catch{/* No marker: an older driver, gone. */}
    rmSync(p,{recursive:true,force:true});
    rmSync(p+'.pid',{force:true});
   }
  }catch{/* Folder absent. */}
 };
 sweep('/dev/shm',/^herald-(claude-run|lark|run)-/);
 sweep(join(root,'control','staging'),/^(cli|dl|in|input)-/);
}
// A host harness's driver still running (its marker in the command line; claude-driver.mjs was the old name).
export const driverAlive=(pid:number)=>{
 if(!pid)return false;
 try{
  process.kill(pid,0);
  const cmd=readFileSync(`/proc/${pid}/cmdline`,'utf8');
  return cmd.includes('claude-driver.mjs')||allHarnesses().some(h=>!!h.driverMarker&&cmd.includes(h.driverMarker));
 }catch{return false;}
};
// A driver left running by the previous server process: watched by pid until it exits, then handled like any exit.
export function adopt(t:any){
 const w:any=new EventEmitter();
 Object.assign(w,{
  pid:t.driver_pid,
  exitCode:null,
  executor:t.executor,
  taskId:t.id,
  sessionKey:sessionKeyOf(t),
  space:t.space_id,
  background:t.mode==='distill',
  adopted:true,
  kill:(sig:string)=>{try{process.kill(t.driver_pid,sig as any);}catch{}},
 });
 const poll=setInterval(()=>{
  if(driverAlive(t.driver_pid))return;
  clearInterval(poll);
  w.exitCode=0;
  w.emit('close',0);
 },2000);
 w.on('close',(code:any)=>driverExited(t.id,t.space_id,w,code,''));
 running.set(t.id,w);
 rearmCliLimit(t,w);
}
// The detached container of a container harness (Codex …) left running by the previous server process: watched
// until it exits, then handled like any exit (the result itself already reached the broker).
export function adoptContainer(t:any){
 const w=watchContainer(t.container,{executor:t.executor,taskId:t.id,sessionKey:sessionKeyOf(t),space:t.space_id,background:t.mode==='distill',adopted:true});
 w.on('close',(code:any,tail:string)=>driverExited(t.id,t.space_id,w,code,tail||''));
 running.set(t.id,w);
 rearmCliLimit(t,w);
}
/** An adopted run of a CLI request keeps its deadline. */
function rearmCliLimit(t:any,w:any){
 if(JSON.parse(t.origin).cli){
  let deadline=t.cli_deadline;
  if(deadline==null){
   // A run started before deadlines were persisted still has its original start checkpoint.
   const start:any=db.prepare("SELECT created FROM checkpoints WHERE task_id=? AND kind='start' ORDER BY id DESC LIMIT 1").get(t.id);
   deadline=Date.parse(start?.created||t.updated)+CLI_LIMIT_MS;
   db.prepare('UPDATE tasks SET cli_deadline=? WHERE id=? AND attempts=?').run(deadline,t.id,t.attempts);
  }
  w.cliTimer=armCliLimit(t.id,t.space_id,t.attempts,deadline);
 }
}
export async function recoverTasks(){
 sweepLeftovers();
 retireCryo();
 void ensureChamber()
  .then(ok=>{if(!ok)event('error','Cryochamber 长期唤醒舱没有启动，长期任务暂由内置调度器负责');})
  .catch(e=>event('error','Cryochamber 长期唤醒舱启动失败：'+String(e?.message||e).slice(0,200)+'；长期任务暂由内置调度器负责'));
 for(const t of db.prepare("SELECT * FROM tasks WHERE status='running'").all() as any[]){
  const where=harnessOf(t.executor)?.launch.where||null;
  let containerRunning=false;
  if(t.container){
   try{
    const r=await exec('docker',['inspect','--format','{{.State.Running}}',t.container]);
    containerRunning=r.stdout.trim()==='true';
   }catch{/* An absent container has no running side effects. */}
  }
  const uncertain=!!db.prepare("SELECT id FROM operations WHERE task_id=? AND status IN ('pending','unknown')").get(t.id);
  const action=recoveryAction({where,driverAlive:driverAlive(t.driver_pid),containerRunning,uncertain});
  if(action==='adopt-host'||action==='adopt-container'){
   if(action==='adopt-host')adopt(t);
   else adoptContainer(t);
   event('recovery','服务重启，任务继续执行（未中断）',t.space_id,t.id);
   continue;
  }
  await stopTask(t.id);
  db.prepare("UPDATE tasks SET status=?,error=?,updated=? WHERE id=? AND status='running'")
   .run(uncertain?'blocked':'queued',uncertain?'外部操作结果未确认，请核对后继续。':'',now(),t.id);
  event('recovery',uncertain?'外部操作待核对，已阻止重复执行':'已恢复原会话任务，继续前会检查已有产物',t.space_id,t.id);
 }
 startPatrol();
 for(const s of db.prepare("SELECT id FROM spaces WHERE kind!='shared'").all() as any[])await spaceInit(s.id);
}
