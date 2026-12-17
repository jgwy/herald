// Runs in flight and how they end: detached task containers watched to exit (watchContainer), the liveness patrol
// (stuck or overtime runs are requeued), retries of recurring jobs and an executor's exit (driverExited).
// Part of the scheduler facade (scheduler.ts).
import {event} from '../store.ts';
import {EventEmitter} from 'node:events';
import {inflight, patrolDecision} from './liveness.ts';
import {rmSync} from 'node:fs';
import {writeFileIn} from '../container/files.ts';
import {db, now} from '../store.ts';
import {saveCheckpoint} from './continuity.ts';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {taskEnded} from '../extensions.ts';
import {TAIL_CHARS} from './container-env.ts';
import {cooldown, kick} from './dispatch.ts';
import {exec, running, stopTask} from './lifecycle.ts';
// ---- Detached containers (container harnesses) ----
// The task input as a file in the session folder, owner-only for the task user (uid 10001); the runner deletes it once read.
export const INPUT_FILE='.herald-input.json';
// The session folder is writable from inside the container: whatever sits at that name (a symlink a task planted to
// the database or a key) is removed first, and the file is written without following links (writeFileIn). A plain
// root write here would have overwritten and chowned any host file (code audit 12-17).
export function writeTaskInput(home:string,input:any){
 rmSync(join(home,INPUT_FILE),{force:true,recursive:true});
 writeFileIn(home,INPUT_FILE,JSON.stringify(input));
}
const LOG_TAIL_LINES='80';
/** Watches a detached container until it exits: emits 'close' (exit code, tail of its log), then removes it.
 *  kill() stops it. Shaped like the executor processes in `running`. */
export function watchContainer(name:string,fields:any){
 const w:any=new EventEmitter();
 Object.assign(w,fields,{container:name,exitCode:null,kill:()=>{void exec('docker',['stop','--time','15',name]).catch(()=>{});}});
 const wait=spawn('docker',['wait',name],{stdio:['ignore','pipe','ignore']});
 let out='';
 wait.stdout.on('data',(b:any)=>{out+=b.toString();});
 wait.on('close',async()=>{
  const code=out.trim()===''?'gone':Number(out.trim());
  let tail='';
  try{
   const r=await exec('docker',['logs','--tail',LOG_TAIL_LINES,name],{maxBuffer:4*1024*1024});
   tail=(r.stdout+r.stderr).slice(-TAIL_CHARS);
  }catch{/* Already removed. */}
  await exec('docker',['rm','-f',name]).catch(()=>{});
  w.exitCode=code;
  w.emit('close',code,tail);
 });
 return w;
}

// ---- Liveness patrol (core/tasks/liveness.ts) ----
// Every minute: a running task silent for 15 minutes (no broker call, none in flight) is stuck; one past its run
// limit holds a slot others need. Either is stopped and queued again to continue in its own conversation (the native
// session and checkpoints carry the work); with an outside operation unconfirmed it is blocked instead, as after a
// restart. A task requeued this way three times in a day is blocked: something keeps failing.
const PATROL_MS=60e3;
const PATROL_REQUEUES=3;
const OVERTIME_COOLDOWN_MS=5*60e3;
let patrolTimer:NodeJS.Timeout|null=null;
export function startPatrol(){
 if(patrolTimer)return;
 patrolTimer=setInterval(()=>void patrol().catch(e=>console.error('[patrol]',String(e?.message||e).slice(0,200))),PATROL_MS);
 patrolTimer.unref();
}
// Exited task containers nobody watches (a run that idled out after the service restarted): removed every ten minutes.
const SWEEP_EVERY=10;
// Marks task containers (and only them: the VPN or git helper containers must never be swept).
export const TASK_LABEL='herald.task';
let patrols=0;
async function sweepExitedContainers(){
 const watched=new Set([...running.values()].map((p:any)=>p?.container).filter(Boolean));
 const r=await exec('docker',['ps','-a','--filter','status=exited','--filter',`label=${TASK_LABEL}`,'--format','{{.Names}}']).catch(()=>({stdout:''}));
 for(const name of String(r.stdout).split('\n').map(x=>x.trim()).filter(Boolean)){
  if(!watched.has(name))await exec('docker',['rm',name]).catch(()=>{});
 }
}
export async function patrol(at=Date.now()){
 if(++patrols%SWEEP_EVERY===0)await sweepExitedContainers();
 for(const t of db.prepare("SELECT * FROM tasks WHERE status='running'").all() as any[]){
  const p=running.get(t.id);
  if(!p||p.starting)continue;
  const verdict=patrolDecision({now:at,heartbeat:t.heartbeat_at,started:t.run_started,updated:t.updated,inflight:inflight.get(t.id)||0,mode:t.mode,cli:!!JSON.parse(t.origin||'{}').cli});
  if(verdict)await requeueRun(t,verdict);
 }
}
async function requeueRun(t:any,verdict:'stalled'|'overtime'){
 const why=verdict==='stalled'?'15 分钟没有任何动静，判定卡住':`本轮已运行超过 ${t.mode==='work'?3:1} 小时`;
 const since=new Date(Date.now()-86400e3).toISOString();
 const before:any=db.prepare("SELECT count(*) n FROM events WHERE task_id=? AND kind='recovery' AND message LIKE '巡检：%' AND created>=?").get(t.id,since);
 const uncertain=db.prepare("SELECT id FROM operations WHERE task_id=? AND status IN ('pending','unknown')").get(t.id);
 const block=uncertain||before.n>=PATROL_REQUEUES;
 const error=uncertain?'外部操作结果未确认，请核对后继续。':block?`巡检一天内已重排 ${before.n} 次仍未完成：${why}`:'';
 // Status first: the executor's exit (driverExited) then finds the task no longer running and leaves it as set here.
 const moved=db.prepare("UPDATE tasks SET status=?,error=?,updated=? WHERE id=? AND status='running'").run(block?'blocked':'queued',error,now(),t.id);
 if(!moved.changes)return;
 saveCheckpoint(t.id,t.executor,'note',`巡检：${why}，已停止本轮${block?'':'并重新排队，下一轮在原会话接着做（先检查已有产物，不重复已完成的操作）'}`);
 event('recovery',`巡检：${why}，${block?'已阻止并保留记录':'已停止本轮并重新排队续跑'}`,t.space_id,t.id);
 if(verdict==='overtime')cooldown.set(t.id,Date.now()+OVERTIME_COOLDOWN_MS);
 // Its token goes first: a /failure or /result the stopped executor still sends must not overwrite the status set here.
 db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(t.id);
 await stopTask(t.id);
 kick();
}
// A recurring job lives only in its task's wake (the 【唤醒】 note in its prompt), so a failed run must not end it:
// it is retried in an hour, at most three times in a row (one executor outage must not end every daily job).
const WAKE_RETRY_MS=3600e3,WAKE_RETRIES=3,WAKE_RETRY_NOTE='定时任务这一轮没做成，1 小时后重试';
export function retryRecurring(t:any,err:string){
 if(!String(t.prompt||'').includes('【唤醒】'))return false;
 const since=new Date(Date.now()-WAKE_RETRIES*WAKE_RETRY_MS-6*3600e3).toISOString();
 const tries:any=db.prepare("SELECT count(*) n FROM events WHERE task_id=? AND kind='progress' AND message LIKE ? AND created>=?").get(t.id,WAKE_RETRY_NOTE+'%',since);
 if(tries.n>=WAKE_RETRIES)return false;
 const at=new Date(Date.now()+WAKE_RETRY_MS).toISOString();
 db.prepare("UPDATE tasks SET status='scheduled',next_wake=?,error=?,updated=? WHERE id=?").run(at,`上一轮失败，1 小时后重试：${err.slice(0,600)}`,now(),t.id);
 event('progress',`${WAKE_RETRY_NOTE}（第 ${tries.n+1} 次）：${err.slice(0,200)}`,t.space_id,t.id);
 return true;
}
// The executor of a task ended (its own process, or an adopted driver after a restart). A task still marked running
// never reported a result: it is kept as blocked with the executor's last output.
export function driverExited(id:string,space:string,p:any,code:any,tail:string){
 clearTimeout(p.cliTimer);
 if(running.get(id)!==p)return;
 taskEnded(id);
 running.delete(id);
 db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(id);
 db.prepare('UPDATE tasks SET driver_pid=NULL WHERE id=?').run(id);
 const current:any=db.prepare('SELECT status FROM tasks WHERE id=?').get(id);
 const exited=`执行器退出（${code}），请检查环境或模型配置。${tail.slice(-1200)}`;
 if(current?.status==='running'&&retryRecurring(db.prepare('SELECT * FROM tasks WHERE id=?').get(id),exited)){kick();return;}
 if(current?.status==='running'){
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=?")
   .run(`执行器退出（${code}），请检查环境或模型配置。${tail.slice(-1200)}`,now(),id);
  event('blocked','执行器退出，任务记录已保留',space,id);
 }
 kick();
}
