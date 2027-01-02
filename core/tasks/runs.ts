import {localeForTask, translate} from '../i18n/server.ts';
// Runs in flight and how they end: detached task containers watched to exit (watchContainer), the liveness patrol
// (stuck or overtime runs are requeued), retries of recurring jobs and an executor's exit (driverExited).
// Part of the scheduler facade (scheduler.ts).
import {instance} from '../instance.ts';
import {expireTaskAuthorizations} from '../auth/task-authorization.ts';
import {event} from '../store.ts';
import {EventEmitter} from 'node:events';
import {inflight, patrolDecision} from './liveness.ts';
import {rmSync} from 'node:fs';
import {writeFileIn} from '../container/files.ts';
import {db, now} from '../store.ts';
import {saveCheckpoint} from './continuity.ts';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {isRemoteWorker,workerArgs} from './placement-provider.ts';
import {join} from 'node:path';
import {taskEnded} from '../extensions.ts';
import {releaseSkills} from '../knowledge/skills.ts';
import {TAIL_CHARS} from './container-env.ts';
import {cooldown, kick} from './dispatch.ts';
import {transitionTask} from './fsm.ts';
import {exec, running, stopTask} from './lifecycle.ts';
// ---- Detached containers (container harnesses) ----
// The task input as a file in the session folder, owner-only for the task user (uid 10001); the runner deletes it once read.
export const INPUT_FILE='.herald-input.json';
// The session folder is writable from inside the container: whatever sits at that name (a symlink a task planted to
// the database or a key) is removed first, and the file is written without following links (writeFileIn). A plain
// root write here would have overwritten and chowned any host file.
export function writeTaskInput(home:string,input:any,file=INPUT_FILE){
 rmSync(join(home,file),{force:true,recursive:true});
 writeFileIn(home,file,JSON.stringify(input));
}
const LOG_TAIL_LINES='80';
/** Watches a detached container until it exits: emits 'close' (exit code, tail of its log), then removes it.
 *  kill() stops it. Shaped like the executor processes in `running`. */
export function watchContainer(name:string,fields:any){
 const w:any=new EventEmitter();
 const docker=async(args:string[],timeout=15000)=>exec('docker',await workerArgs(name,args),{timeout,maxBuffer:4*1024*1024});
 let stopping=false;
 const stop=async()=>{
  if(stopping)return;
  stopping=true;
  while(w.exitCode===null){
   try{await docker(['stop','--time','15',name],25000);return;}
   catch{await delay(5000,undefined,{ref:false});}
  }
 };
 Object.assign(w,fields,{container:name,exitCode:null,kill:()=>void stop()});
 // A dropped Docker connection says nothing about the container. Keep watching the
 // same attempt until Docker reports an exit or confirms the name is absent.
 async function watch(){
  let code:number|'gone'='gone';
  for(;;){
   try{
    const args=await workerArgs(name,['wait',name]);
    const out=await new Promise<string>((resolve,reject)=>{
     const child=spawn('docker',args,{stdio:['ignore','pipe','ignore']});
     let result='';
     child.stdout.on('data',chunk=>{result+=chunk.toString();});
     child.once('error',reject);
     child.once('close',exit=>resolve(exit===0?result.trim():''));
    });
    if(/^-?\d+$/.test(out)){code=Number(out);break;}
   }catch{/* Check presence on the original engine below. */}
   try{
    const result=await docker(['ps','-a','--filter','name=^/'+name+'$','--format','{{.Names}}']);
    if(!result.stdout.trim())break;
   }catch{/* The engine may still be unreachable. */}
   await delay(5000,undefined,{ref:false});
  }
  let tail='';
  if(code!=='gone'){
   try{
    const r=await docker(['logs','--tail',LOG_TAIL_LINES,name]);
    tail=(r.stdout+r.stderr).slice(-TAIL_CHARS);
   }catch{/* Already removed. */}
   await docker(['rm','-f',name]).catch(()=>{});
  }
  w.exitCode=code;
  w.emit('close',code,tail);
 }
 void watch();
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
export const TASK_LABEL=instance.prefix+'.task';
let patrols=0;
async function sweepExitedContainers(){
 const watched=new Set([...running.values()].map((p:any)=>p?.container).filter(Boolean));
 const r=await exec('docker',['ps','-a','--filter','status=exited','--filter',`label=${TASK_LABEL}`,'--format','{{.Names}}']).catch(()=>({stdout:''}));
 for(const name of String(r.stdout).split('\n').map(x=>x.trim()).filter(Boolean)){
  if(!watched.has(name))await exec('docker',['rm',name]).catch(()=>{});
 }
}
export async function patrol(at=Date.now()){
 expireTaskAuthorizations(at);
 if(++patrols%SWEEP_EVERY===0)await sweepExitedContainers();
 for(const t of db.prepare("SELECT * FROM tasks WHERE status='running'").all() as any[]){
  const p=running.get(t.id);
  if(!p||p.starting)continue;
  const verdict=patrolDecision({now:at,heartbeat:t.heartbeat_at,started:t.run_started,updated:t.updated,inflight:inflight.get(t.id)||0,mode:t.mode,cli:!!JSON.parse(t.origin||'{}').cli});
  if(verdict)await requeueRun(t,verdict);
 }
}
async function requeueRun(t:any,verdict:'stalled'|'overtime'){
 const why=verdict==='stalled'?translate(localeForTask(t), "No activity for 15 minutes", "15 分钟没有任何动静，判定卡住"):translate(localeForTask(t), "This run exceeded {first} hours", "本轮已运行超过 {first} 小时", {first: t.mode==='work'?3:1});
 const since=new Date(Date.now()-86400e3).toISOString();
 const before:any=db.prepare("SELECT count(*) n FROM events WHERE task_id=? AND kind='recovery' AND (message LIKE '巡检：%' OR message LIKE 'Task check:%') AND created>=?").get(t.id,since);
 const uncertain=db.prepare("SELECT id FROM operations WHERE task_id=? AND status IN ('pending','unknown')").get(t.id);
 const block=uncertain||before.n>=PATROL_REQUEUES;
 const error=uncertain?translate(localeForTask(t), "Verify the external action before continuing.", "外部操作结果未确认，请核对后继续。"):block?translate(localeForTask(t), "Task still incomplete after {n} retries in one day. {why}", "巡检一天内已重排 {n} 次仍未完成：{why}", {n: before.n, why}):'';
 // Status first: the executor's exit (driverExited) then finds the task no longer running and leaves it as set here.
 const moved=transitionTask(t.id,block?'blocked':'queued',{from:'running',expectedAttempts:t.attempts,set:{error}});
 if(!moved.ok)return;
 saveCheckpoint(t.id,t.executor,'note',translate(localeForTask(t),block?'Task check: {why}. Run stopped.':'Task check: {why}. Continue the same session after checking existing results. Do not repeat completed operations.',block?'巡检：{why}，已停止本轮':'巡检：{why}，已停止本轮并重新排队，下一轮在原会话接着做（先检查已有产物，不重复已完成的操作）',{why}));
 event('recovery',translate(localeForTask(t),block?'Task check: {why}. Blocked, records retained.':'Task check: {why}. Run stopped and requeued.',block?'巡检：{why}，已阻止并保留记录':'巡检：{why}，已停止本轮并重新排队续跑',{why}),t.space_id,t.id);
 if(verdict==='overtime')cooldown.set(t.id,Date.now()+OVERTIME_COOLDOWN_MS);
 await stopTask(t.id);
 kick();
}
// A recurring job lives only in its task's wake (the 【唤醒】 note in its prompt), so a failed run must not end it:
// it is retried in an hour, at most three times in a row (one executor outage must not end every daily job).
const WAKE_RETRY_MS=3600e3,WAKE_RETRIES=3,WAKE_RETRY_EN='Scheduled run failed. Retrying in one hour',WAKE_RETRY_NOTE='定时任务这一轮没做成，1 小时后重试';
export function retryRecurring(t:any,err:string){
 if(!String(t.prompt||'').includes('【唤醒】'))return false;
 const since=new Date(Date.now()-WAKE_RETRIES*WAKE_RETRY_MS-6*3600e3).toISOString();
 const tries:any=db.prepare("SELECT count(*) n FROM events WHERE task_id=? AND kind='progress' AND (message LIKE ? OR message LIKE ?) AND created>=?").get(t.id,WAKE_RETRY_NOTE+'%',WAKE_RETRY_EN+'%',since);
 if(tries.n>=WAKE_RETRIES)return false;
 const at=new Date(Date.now()+WAKE_RETRY_MS).toISOString();
 const moved=transitionTask(t.id,'scheduled',{
  from:'running',expectedAttempts:t.attempts,
  set:{next_wake:at,error:translate(localeForTask(t), "The previous run failed. Retrying in an hour: {first}", "上一轮失败，1 小时后重试：{first}", {first: err.slice(0,600)})},
 });
 if(!moved.ok)return false;
 event('progress',translate(localeForTask(t),WAKE_RETRY_EN+' (attempt {attempt}): {error}',WAKE_RETRY_NOTE+'（第 {attempt} 次）：{error}',{attempt:tries.n+1,error:err.slice(0,200)}),t.space_id,t.id);
 return true;
}
// The executor of a task ended (its own process, or an adopted driver after a restart). A task still marked running
// never reported a result: it is kept as blocked with the executor's last output.
export function driverExited(id:string,space:string,p:any,code:any,tail:string){
 clearTimeout(p.cliTimer);
 if(running.get(id)!==p)return;
 releaseSkills(id,p.attempt);
 running.delete(id);
 const current:any=db.prepare('SELECT status,origin,space_id,prompt,id,attempts FROM tasks WHERE id=?').get(id);
 if(!current||(p.attempt!=null&&current.attempts!==p.attempt)){kick();return;}
 taskEnded(id);
 if(isRemoteWorker(p.container))db.prepare('UPDATE tasks SET container=NULL WHERE id=? AND attempts=? AND container=?').run(id,p.attempt,p.container);
 db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(id);
 db.prepare('UPDATE tasks SET driver_pid=NULL WHERE id=?').run(id);
 if(current?.status!=='running'){kick();return;}
 const locale=localeForTask(current);
 const exited=translate(locale,"Harness exited ({code}). Check the environment or model settings. {second}", "执行器退出（{code}），请检查环境或模型配置。{second}", {code, second: tail.slice(-1200)});
 if(!(code==='gone'&&isRemoteWorker(p.container))&&retryRecurring(current,exited)){kick();return;}
 const moved=transitionTask(id,'blocked',{from:'running',expectedAttempts:current.attempts,publish:false,set:{error:exited}});
 if(moved.ok)event('blocked',translate(locale,"Harness exited. Task record retained.", "执行器退出，任务记录已保留"),space,id);
 kick();
}
