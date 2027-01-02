import {localeForOrigin, localeForTask, t as tr, translate} from '../i18n/server.ts';
// Task lifecycle around the runs: create a task (taskCreate), prepare a scene (spaceInit), stop a run (stopTask), clear
// leftovers, and after a restart adopt live executors or requeue/block the rest (recoverTasks, adopt, adoptContainer).
// Part of the scheduler facade (scheduler.ts).
import {instance} from '../instance.ts';
import {sweepSkillRuns} from '../knowledge/skills.ts';
import {event} from '../store.ts';
import {sessionKeyFor, currentChatBranch} from '../conversation/collab.ts';
import {EventEmitter} from 'node:events';
import {recoveryAction} from './liveness.ts';
import {chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import {db, hash, now, root} from '../store.ts';
import {allHarnesses, harnessOf} from '../harness.ts';
import {armWakeTimer, retireCryo} from './longwake.ts';
import {transitionTask} from './fsm.ts';
import {execFile} from 'node:child_process';
import {join, resolve, isAbsolute} from 'node:path';
import {sessionKeyOf} from '../container/files.ts';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {activeCliTier, ownerPrivateSeat, validHookOrigin} from '../access/who.ts';
import {answeredOrigin, effectiveTask} from '../access/authority.ts';
import {CLI_LIMIT_MS, armCliLimit} from './container-env.ts';
import {kick} from './dispatch.ts';
import {getPlacementProvider,isRemoteWorker,workerArgs,workerNodeId} from './placement-provider.ts';
import {driverExited, startPatrol, watchContainer} from './runs.ts';
export const exec=promisify(execFile);
export interface RunningTaskHandle {
 taskId?: string;
 sessionKey?: string;
 space?: string;
 executor?: string;
 attempt?: number;
 container?: string;
 background?: boolean;
 starting?: boolean;
 adopted?: boolean;
 pid?: number;
 exitCode?: number | null;
 cliTimer?: NodeJS.Timeout;
 kill?: (signal?: any) => void;
 once?: (...args: any[]) => any;
 on?: (...args: any[]) => any;
 [key: string]: any;
}
export interface CompactionHandle {
 sessionKey: string;
 space: string;
 executor: string;
 background: true;
 kill?: (signal?: any) => void;
 [key: string]: any;
}
// Compactions hold session and capacity reservations, never a task identity.
export const compacting=new Map<string,CompactionHandle>();
export const running=new Map<string,RunningTaskHandle>();
// Task status: awaiting_approval → queued (runnable now) → running → complete | blocked | paused | cancelled.
// scheduled = asleep until next_wake (a follow-up the task booked, or a usage-limit retry).

export const brokerURL=instance.brokerURL;
// A proxy can stop routing to this host while active workers still report results.
const drainFile=process.env.HERALD_DRAIN_FILE;
if (drainFile && !isAbsolute(drainFile)) throw Error('HERALD_DRAIN_FILE must be absolute');
let stopping=false,starting=false;
export function holdStartup(enabled:boolean){starting=enabled;}
export function beginShutdown(){stopping=true;}
export function isDraining(){
 if(stopping||starting)return true;
 if(!drainFile)return false;
 try{return !!lstatSync(drainFile,{throwIfNoEntry:false});}catch{return true;}
}

export let maintenance=false;
export const hasActiveWorkers=()=>running.size>0||compacting.size>0;
export async function quiescent<T>(fn:()=>Promise<T>):Promise<T>{
 if(maintenance||hasActiveWorkers())throw Object.assign(new Error(tr("Execution or context compaction is in progress. Back up later.", "执行或上下文整理仍在进行，请稍后备份")),{statusCode:409});
 maintenance=true;
 try{return await fn();}finally{maintenance=false;}
}

const SQL_INSERT_TASK='INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved,session_key,executor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
function insertTask(space:string,title:string,prompt:string,mode:string,origin:any,approved:boolean,sessionKey?:string|null,operation?:{id:string;task_id:string}){
 if(origin.cliUser&&!activeCliTier(origin.cliUser))throw Object.assign(new Error(tr("CLI account disabled.", "命令行账号已停用")),{statusCode:403});
 const id=randomUUID();
 if(origin.sharedThread&&!origin.sharedTurnId)origin={...origin,sharedTurnId:id};
 if(operation)origin={...origin,approvedOperation:{id:operation.id,task_id:operation.task_id,continuation:id}};
 db.prepare(SQL_INSERT_TASK).run(
  id,space,title,prompt,approved?'queued':'awaiting_approval',mode,JSON.stringify(origin),
  now(),now(),approved?now():null,sessionKey||sessionKeyFor(space,origin,id),'',
 );
 return id;
}

async function publishTask(space:string,id:string,approved:boolean){
 event('task',approved?tr("Task queued.", "任务已加入队列"):tr("New request awaiting owner approval.", "新请求等待本人批准"),space,id);
 if(approved)await spaceInit(space);
 return id;
}
export async function taskCreate(space:string,title:string,prompt:string,mode:string,origin:any,approved:boolean,sessionKey?:string|null,operation?:{id:string;task_id:string}){
 if (origin?.deduplicateHook) {
  if (!validHookOrigin(origin) || mode!=='qa' || operation || !approved) {
   throw Object.assign(new Error(tr('Expected an authenticated read-only hook.','需要已验证的只读回调。')),
    {statusCode:400,code:'INVALID_HOOK_REQUEST'});
  }
  const key=hash(JSON.stringify([space,origin.hook,origin.hookConnection??null,origin.senderId,origin.messageId]));
  const digest=hash(JSON.stringify([title,prompt,sessionKey??null]));
  // Persist the receipt on the task itself before any asynchronous publication.
  const previous=db.prepare(`SELECT id,json_extract(origin,'$.hookRequestDigest') AS digest FROM tasks
   WHERE json_extract(origin,'$.hookRequestKey') IS NOT NULL AND json_extract(origin,'$.hookRequestKey')=?`).get(key);
  if (previous) {
   if (previous.digest!==digest) throw Object.assign(new Error(tr('The delivery ID already has a different request.','该投递编号已经用于另一项请求。')),
    {statusCode:409,code:'HOOK_REQUEST_CONFLICT'});
   return String(previous.id);
  }
  origin={...origin,hookRequestKey:key,hookRequestDigest:digest};
 }
 const id=insertTask(space,title,prompt,mode,origin,approved,sessionKey,operation);
 return publishTask(space,id,approved);
}

// An asynchronous question may be answered once, even after its requesting turn ended.
// Only the owner-facing question record holds the answer. Its continuation gets a fresh
// session, so a later turn in the original group cannot resume this private exchange.
export async function createAnswerTurn(outboxId:string,answer:string){
 if(!answer)return null;
 const questionId='dm-'+outboxId;
 const row:any=db.prepare(`SELECT t.*,o.body AS question FROM outbox o JOIN tasks t ON t.id=o.task_id
  WHERE o.id=? AND o.kind='question' AND o.ref=t.id AND o.status='sent'
  AND t.approved IS NOT NULL AND t.status IN ('running','complete','scheduled','blocked')
  AND NOT EXISTS (SELECT 1 FROM questions WHERE id=?)`).get(outboxId,questionId);
 if(!row)return null;
 const parent=effectiveTask(row);
 const prior=answeredOrigin(parent);
 const privateChat=ownerPrivateSeat(parent)&&prior.isPrivate;
 // The parent may itself be answering an earlier question. Its private answer binding
 // stays with that turn, independent of which follow-up was most recently created.
 const {ownerAnswerNext,ownerAnswerTurn,...context}=prior;
 const origin={...context,ownerAnswerId:questionId,ownerAnswerSource:parent.id,hideFromMainChat:privateChat?prior.hideFromMainChat:true};
 const session=privateChat&&currentChatBranch(parent)?parent.session_key:'owner-answer-'+outboxId;
 const prompt=translate(localeForOrigin({isOwner:true, isPrivate:true}), "The owner replied. Continue “{title}”.\n{second}", "本人已答复，请继续原任务「{title}」。\n{second}", {title: parent.title, second: parent.prompt.slice(0,4000)});
 let id:string;
 db.exec('SAVEPOINT owner_answer');
 try{
  db.prepare('INSERT INTO questions(id,task_id,body,answer,created) VALUES(?,?,?,?,?)')
   .run(questionId,parent.id,parent.question,answer,now());
  id=insertTask(parent.space_id,translate(localeForOrigin({isOwner:true, isPrivate:true}), "Owner reply: ", "本人回复：")+parent.title.slice(0,60),prompt,parent.mode,origin,true,session);
  db.prepare("UPDATE tasks SET origin=json_set(origin,'$.ownerAnswerTurn',id) WHERE id=?").run(id);
  db.prepare('UPDATE tasks SET origin=? WHERE id=?')
   .run(JSON.stringify({...prior,ownerAnswerNext:id}),parent.id);
  db.exec('RELEASE owner_answer');
 }catch(error){
  db.exec('ROLLBACK TO owner_answer; RELEASE owner_answer');
  throw error;
 }
 return publishTask(parent.space_id,id,true);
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
// Legacy Cryochamber daemons (including chambers/longterm) are terminated on startup;
// all scheduled wakes run in-process via core/tasks/longwake.ts.
export {retireCryo};
// How long a host driver gets to exit after SIGTERM before its process group is killed.
const HOST_STOP_GRACE_MS=20000;
export async function stopTask(id:string){
 const t:any=db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 if(!t)return;
 // Revoke before signaling the driver. Never touch a later attempt after awaiting I/O.
 db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(id);
 const stillCurrent=()=>!!db.prepare('SELECT 1 FROM tasks WHERE id=? AND attempts=? AND container IS ?').get(id,t.attempts,t.container);
 const p=running.get(id);
 if(p?.taskId===id&&p.executor&&harnessOf(p.executor)?.launch.where==='host'){
  await new Promise<void>(resolve=>{
   const timeout=setTimeout(resolve,HOST_STOP_GRACE_MS).unref();
   const done=()=>{clearTimeout(timeout);resolve();};
   p.once?.('close',done);
   p.kill?.('SIGTERM');
   if(!p.once||p.exitCode!=null)done();
  });
  if(!stillCurrent())return;
  if(running.get(id)===p&&p.exitCode===null&&p.pid){try{process.kill(-p.pid,'SIGKILL');}catch{}}
 }
 // The watcher retries on the original engine if Docker is temporarily unavailable.
 if(t.container&&p&&p.container===t.container&&p.kill){p.kill();return;}
 if(isRemoteWorker(t.container)){
  try{await exec('docker',await workerArgs(t.container,['stop','--time','15',t.container]),{timeout:25000});}
  catch{return;}
 }else if(t.container){try{await exec('docker',['stop','--time','15',t.container]);}catch{}}
 // Containers of container harnesses run without --rm (their logs are read after exit): one nobody watches goes now.
 if(t.container&&!running.has(id)&&stillCurrent()){
  const args=await workerArgs(t.container,['rm','-f',t.container]);
  if(!running.has(id)&&stillCurrent())await exec('docker',args,{timeout:15000}).catch(()=>{});
 }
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
 const prefix = instance.tag ? 'herald-' + instance.tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-' : 'herald-';
 sweep('/dev/shm',new RegExp('^' + prefix + '(claude-run|lark|run)-[A-Za-z0-9]{6}$'));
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
  attempt:t.attempts,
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
 const w=watchContainer(t.container,{executor:t.executor,taskId:t.id,attempt:t.attempts,sessionKey:sessionKeyOf(t),space:t.space_id,background:t.mode==='distill',adopted:true});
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
 await recoverRunningTasks();
 armWakeTimer(kick);
 sweepSkillRuns();
 startPatrol();
 for(const s of db.prepare("SELECT id FROM spaces WHERE kind!='shared'").all() as any[])await spaceInit(s.id);
}
/** Settle interrupted runs before the scheduler accepts work. */
export async function recoverRunningTasks(){
 const placementProvider=getPlacementProvider();
 const rows=db.prepare("SELECT * FROM tasks WHERE status='running' OR container GLOB 'hw-*--*'").all() as any[];
 for(const t of rows){
  if(t.status!=='running'&&!isRemoteWorker(t.container))continue;
  const where=harnessOf(t.executor)?.launch.where||null;
  // Only container harnesses receive remote placements. Reattach even during
  // an outage: losing contact must not start a duplicate local attempt.
  if(isRemoteWorker(t.container)){
   if(!placementProvider?.hasNode(workerNodeId(t.container)!)){
    const error=translate(localeForTask(t),'Worker node missing. Restore its configuration before resuming.','执行节点未配置，请恢复原节点配置后再继续。');
    const moved=transitionTask(t.id,'blocked',{from:['running','queued','scheduled'],expectedAttempts:t.attempts,publish:false,set:{error}});
    db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(t.id);
    if(moved.ok)event('blocked',error,t.space_id,t.id);
    continue;
   }
   adoptContainer(t);
   if(t.status!=='running')await stopTask(t.id);
   continue;
  }
  let containerRunning=false,unknownEngine=false;
  if(t.container){
   try{
    const r=await exec('docker',['inspect','--format','{{.State.Running}}',t.container],{timeout:5000});
    containerRunning=r.stdout.trim()==='true';
    unknownEngine=!['true','false'].includes(r.stdout.trim());
   }catch{
    // A lost socket is not proof of exit. Only an empty successful inventory confirms absence.
    try{
     const r=await exec('docker',['ps','-a','--filter','name=^/'+t.container+'$','--format','{{.Names}}'],{timeout:5000});
     unknownEngine=!!r.stdout.trim();
    }catch{unknownEngine=true;}
   }
   if(unknownEngine){
    if(where==='container'){adoptContainer(t);continue;}
    if(where!=='host'||!driverAlive(t.driver_pid)){
     const error=translate(localeForTask(t),'Worker state unknown. Check the original engine before retrying.','执行状态未知，请核对原引擎后再重试。');
     const moved=transitionTask(t.id,'blocked',{from:'running',expectedAttempts:t.attempts,set:{error}});
     if(moved.ok){
      db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(t.id);
      event('blocked',error,t.space_id,t.id);
     }
     continue;
    }
   }
  }
  const uncertain=!!db.prepare("SELECT id FROM operations WHERE task_id=? AND status IN ('pending','unknown')").get(t.id);
  const action=recoveryAction({where,driverAlive:driverAlive(t.driver_pid),containerRunning,uncertain});
  if(action==='adopt-host'||action==='adopt-container'){
   if(action==='adopt-host')adopt(t);
   else adoptContainer(t);
   event('recovery',translate(localeForTask(t), "The service restarted. The task continued without interruption.", "服务重启，任务继续执行（未中断）"),t.space_id,t.id);
   continue;
  }
  await stopTask(t.id);
  const moved=transitionTask(t.id,uncertain?'blocked':'queued',{
   from:'running',expectedAttempts:t.attempts,
   set:{error:uncertain?translate(localeForTask(t), "Verify the result of the external operation before continuing.", "外部操作结果未确认，请核对后继续。"):''},
  });
  if(!moved.ok)continue;
  event('recovery',uncertain?translate(localeForTask(t), "An external action needs verification. Duplicate execution blocked.", "外部操作待核对，已阻止重复执行"):translate(localeForTask(t), "Session recovered. Existing work will be checked before continuing.", "已恢复原会话任务，继续前会检查已有产物"),t.space_id,t.id);
 }
}
