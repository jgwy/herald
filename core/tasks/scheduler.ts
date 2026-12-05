// Task lifecycle: create, schedule, start (container + executor), stop, recover after restarts.
// Entry points: taskCreate() (new task), spaceInit()/kick() (make work runnable and run a scheduler pass),
// dispatchPass()/pickNext() (the scheduler), startTask() (container + executor for one task), stopTask(),
// recoverTasks() (after a restart: adopt live drivers, requeue or block the rest), driverExited() (an executor ended),
// quiescent() (run something while no task is running, e.g. a backup).
import {event} from '../store.ts';
import {guideIndex} from '../knowledge/library.ts';
import {sessionKeyFor} from '../conversation/collab.ts';
import {EventEmitter} from 'node:events';
import {buildPrompt,modelChoice,handoff,noteSessionRun,noticeSiblings,taskRole} from '../conversation/conversation.ts';
import {chatContext} from '../conversation/collab.ts';
import {chmodSync,chownSync,existsSync,mkdirSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {collabSettings, db, getSetting, hash, now, ownerRules, root} from '../store.ts';
import {continuity,saveCheckpoint} from './continuity.ts';
import {allHarnesses,harnessOf,pickHarness,type LoadedHarness} from '../harness.ts';
import {memoryFor} from '../knowledge/memory.ts';
import {ensureChamber,inProcessMayStart} from './longwake.ts';
import {turnNote} from '../../prompts/index.mjs';
import {execFile,spawn} from 'node:child_process';
import {join,resolve} from 'node:path';
import {kbMounts,kbOverview} from '../knowledge/kb.ts';
import {readFileIn,sessionKeyOf,workspaceOf} from '../container/files.ts';
import {preloadAttachments} from '../conversation/attachments.ts';
import {ownerWriteProxy} from '../container/egress.ts';
import {OWN_TOOLS_MOUNT,ownToolsDir} from '../broker/owntools.ts';
import {promisify} from 'node:util';
import {randomBytes,randomUUID} from 'node:crypto';
import {mountedSkills,skillCatalog} from '../knowledge/skills.ts';
import {mcpServersFor} from '../container/mcp.ts';
import {AGENT, profileEnv, TZ} from '../profile.mjs';
import {containerExtras, guestBase, persona, promptText, searchProvider, taskEnded} from '../extensions.ts';
import {fromHook, grantView, memberConfig, memberValueText, memberWork, ownerSpoke, readSpace, taint, taskAudience} from '../access/index.ts';
import {activeCliTier} from '../access/who.ts';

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
  if(harnessOf(t.executor)?.launch.where==='host'&&driverAlive(t.driver_pid)){
   adopt(t);
   event('recovery','服务重启，任务继续执行（未中断）',t.space_id,t.id);
   continue;
  }
  let live=false;
  if(t.container){
   try{
    const r=await exec('docker',['inspect','--format','{{.State.Running}}',t.container]);
    live=r.stdout.trim()==='true';
   }catch{/* An absent container has no running side effects. */}
  }
  if(live)await stopTask(t.id);
  const uncertain=db.prepare("SELECT id FROM operations WHERE task_id=? AND status IN ('pending','unknown')").get(t.id);
  db.prepare("UPDATE tasks SET status=?,error=?,updated=? WHERE id=? AND status='running'")
   .run(uncertain?'blocked':'queued',uncertain?'外部操作结果未确认，请核对后继续。':'',now(),t.id);
  event('recovery',uncertain?'外部操作待核对，已阻止重复执行':'已恢复原会话任务，继续前会检查已有产物',t.space_id,t.id);
 }
 for(const s of db.prepare("SELECT id FROM spaces WHERE kind!='shared'").all() as any[])await spaceInit(s.id);
}
// ---------- scheduler ----------
// One in-process scheduler for all scenes. kick() runs a pass soon (calls coalesce); after each pass a timer is set for
// the next scheduled wake, never more than a minute away. A pass starts every task it may start right now: live
// messages first (oldest first, across scenes), a busy conversation's new message in a fork of it, and background
// knowledge work in at most one slot while one stays free for live messages. Starting is not awaited in the pass:
// each start holds a placeholder in `running`, so capacity and busy conversations are counted from the first moment.
let passPending=false,passRunning=false,passAgain=false,wakeTimer:NodeJS.Timeout|null=null;
const cooldown=new Map<string,number>();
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
 return !o.implicit&&(!!o.cli||o.platform==='dashboard'||(!!o.chatId&&o.senderType!=='app'));
}
const SQL_RUNNABLE="SELECT * FROM tasks WHERE status='queued' OR (status='scheduled' AND next_wake<=?) ORDER BY created";
export function pickNext(skip:Set<string>){
 // maxParallel slots for everything, plus one reserved for interactive messages, used only when the others are full.
 const max=collabSettings().maxParallel;
 if(running.size>max)return null;
 const reserveOnly=running.size>=max;
 const workers=[...running.values()];
 const busyKeys=new Set(workers.map((p:any)=>p.sessionKey));
 const background=workers.filter((p:any)=>p.background).length;
 const startable=(x:any)=>!running.has(x.id)
  &&!skip.has(x.id)
  &&!((cooldown.get(x.id)||0)>Date.now())
  &&(!reserveOnly||interactive(x))
  &&(x.status!=='scheduled'||inProcessMayStart(x));
 const queued=(db.prepare(SQL_RUNNABLE).all(now()) as any[]).filter(startable);
 const free=(x:any)=>!busyKeys.has(x.session_key||x.id);
 let t:any=queued.find(x=>x.mode!=='distill'&&free(x));
 // A message whose conversation is busy runs in a fork of that conversation instead of waiting.
 if(!t){
  const f=queued.find(x=>x.mode!=='distill'&&x.status==='queued'&&x.session_key&&!x.attempts&&JSON.parse(x.origin||'{}').chatId);
  if(f){
   f.session_key=`${f.session_key}~p${randomBytes(3).toString('hex')}`;
   db.prepare('UPDATE tasks SET session_key=? WHERE id=?').run(f.session_key,f.id);
   t=f;
  }
 }
 if(!t&&background===0&&running.size<max-1)t=queued.find(x=>x.mode==='distill'&&free(x));
 return t||null;
}
export async function dispatchPass(){
 if(passRunning){passAgain=true;return;}
 passRunning=true;
 try{
  const tried=new Set<string>();
  while(!maintenance){
   const t=pickNext(tried);
   if(!t)break;
   tried.add(t.id);
   void startTask(t.space_id,t).catch(e=>{
    running.delete(t.id);
    console.error('[startTask]',t.id,String(e?.message||e).slice(0,300));
   });
  }
 }catch(e:any){event('error','调度失败：'+String(e?.message||e).slice(0,200));}
 finally{
  passRunning=false;
  if(passAgain){passAgain=false;kick();}
  armWake();
 }
}
export function armWake(){
 if(wakeTimer)clearTimeout(wakeTimer);
 const next:any=db.prepare("SELECT MIN(next_wake) at FROM tasks WHERE status='scheduled'").get();
 const delay=next?.at?Math.max(500,Math.min(60000,Date.parse(next.at)-Date.now()+250)):60000;
 wakeTimer=setTimeout(kick,delay);
}
// Friends' tasks run on their own internal network (herald-guest): only the read-only egress proxy and a broker relay
// are reachable there, never the intranet proxy, the server-tool proxy or the git forwarder.
export const EGRESS='http://172.30.77.60:8080';
export const GUEST_EGRESS='http://172.30.78.60:8080';
export const GUEST_GW='172.30.78.1';
export const CA=join(root,'egress','ca-bundle.pem');
const warnedMounts=new Set<string>();
function missingMount(id:string,point:string){
 if(warnedMounts.has(id))return;
 warnedMounts.add(id);
 event('system',`扩展技能 ${id} 没有挂载点 ${point}（应用目录只读时需随代码提供），本次容器不带这个技能`,'private');
}
const PROXY_VARS=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'];
const CA_VARS=['SSL_CERT_FILE','CURL_CA_BUNDLE','REQUESTS_CA_BUNDLE','GIT_SSL_CAINFO','PIP_CERT','NODE_EXTRA_CA_CERTS'];
export function egressArgs(guest=false,proxyOverride=''){
 const proxy=proxyOverride||(guest?GUEST_EGRESS:EGRESS);
 const gw=guest?GUEST_GW:'172.30.77.1';
 const env=PROXY_VARS.flatMap(k=>['-e',`${k}=${proxy}`]).concat([
  '-e',`NO_PROXY=${gw},localhost,127.0.0.1`,
  '-e',`no_proxy=${gw},localhost,127.0.0.1`,
  '-e','NODE_USE_ENV_PROXY=1',
 ]);
 if(!existsSync(CA))return env;
 return env.concat(['-v',`${CA}:/etc/herald-ca.pem:ro`,...CA_VARS.flatMap(k=>['-e',`${k}=/etc/herald-ca.pem`])]);
}
// Copies notes.md from another session of the same conversation into a freshly created session folder.
export function inheritNotes(fromHome:string,home:string){
 try{
  writeFileSync(join(home,'notes.md'),readFileIn([fromHome],join(fromHome,'notes.md'),2*1024*1024));
  chownSync(join(home,'notes.md'),10001,10001);
 }catch{/* No usable notes there. */}
}
// Generation number of a rotated session folder ('<key>-g<n>'); 0 for the first one.
const generation=(dir:string)=>Number(dir.split('-g')[1])||0;
export function prepareSessionHome(space:string,key:string,h?:LoadedHarness|null){
 const home=join(root,'spaces',space,'sessions',key),freshHome=!existsSync(home);
 mkdirSync(home,{recursive:true,mode:0o770});
 chownSync(home,10001,10001);
 // Group-writable so server-run tools (uid 10003, group 10001) can work in the session too.
 chmodSync(home,0o770);
 // A fork starts from the busy conversation it branched off: same notes, and a harness that can fork its native session
 // (Claude's --fork-session) resumes the parent's.
 const forkFrom=key.includes('~')&&!h?.hasSession(home,key)?key.slice(0,key.lastIndexOf('~')):null;
 const sessions=join(root,'spaces',space,'sessions');
 if(forkFrom&&freshHome)inheritNotes(join(sessions,forkFrom),home);
 // A rotated session keeps the conversation notes of the previous generation.
 if(freshHome&&/-g\d+$/.test(key)){
  const base=key.replace(/-g\d+$/,'');
  const prev=readdirSync(sessions)
   .filter(d=>(d===base||d.startsWith(base+'-g'))&&d!==key&&existsSync(join(sessions,d,'notes.md')))
   .sort((a,b)=>generation(b)-generation(a))[0];
  if(prev)inheritNotes(join(sessions,prev),home);
 }
 return {home,forkFrom};
}
// A task that could not start but is still queued waits this long before the next attempt.
const START_COOLDOWN_MS=30000;
export async function startTask(space:string,t:any){
 running.set(t.id,{starting:true,taskId:t.id,sessionKey:sessionKeyOf(t),space,background:t.mode==='distill'});
 const started=await startTaskInner(space,t).finally(()=>{if(running.get(t.id)?.starting)running.delete(t.id);});
 // Not started: a slot is free again; if the task is still queued (e.g. the worker image is not ready) it rests 30 s.
 if(!started){
  const status=(db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as any)?.status;
  if(['queued','scheduled'].includes(status))cooldown.set(t.id,Date.now()+START_COOLDOWN_MS);
  kick();
 }
 return started;
}

// The task image (image/Dockerfile); HERALD_IMAGE names another build, e.g. a new tag being tried.
const WORKER_IMAGE=process.env.HERALD_IMAGE||'herald-worker:0.1.0';
// The container's PATH: the image's own. Extensions put their tool folders under <data>/tools (mounted at /opt/tools)
// and add them in front through containerExtras().path.
export const CONTAINER_PATH='/opt/python/bin:/opt/worker/node_modules/.bin:/usr/local/bin:/usr/bin:/bin';
// Lifetime of a task's broker token.
const WORKER_TOKEN_TTL_MS=7*86400e3;
// Scratch files in a work task's /workspace/.tmp older than this are cleared when the task starts.
const SCRATCH_MAX_AGE_MS=86400e3;
// How much of the executor's stdout/stderr is kept for the blocked message when it exits without a result.
const TAIL_CHARS=3000;

// /tmp is a 512 MB tmpfs: work tasks put temp files and package caches on the workspace disk (CPU torch installs
// do not fit in /tmp). Temp files older than a day are cleared at start.
function workScratchArgs(t:any):string[]{
 try{
  const ws=workspaceOf(t),tmp=join(ws,'.tmp');
  mkdirSync(tmp,{recursive:true,mode:0o770});
  chownSync(tmp,10001,10001);
  for(const f of readdirSync(tmp)){
   try{if(Date.now()-statSync(join(tmp,f)).mtimeMs>SCRATCH_MAX_AGE_MS)rmSync(join(tmp,f),{recursive:true,force:true});}catch{}
  }
  return ['-e','TMPDIR=/workspace/.tmp','-e','UV_CACHE_DIR=/workspace/.cache/uv','-e','PIP_CACHE_DIR=/workspace/.cache/pip'];
 }catch{/* no workspace yet: keep /tmp */return [];}
}

// A webhook's task gets its own empty workspace (files.ts workspaceOf), owned by the agent's uid like the others.
function ensureHookWorkspace(t:any){
 const dir=workspaceOf(t);
 mkdirSync(dir,{recursive:true,mode:0o770});
 try{chownSync(dir,10001,10001);}catch{/* Deployment pre-creates ownership; no privilege escalation from the service. */}
}

// Who is asking, as the rules and the prompt see it: a CLI guest, an outside agent through a webhook, a chat member, or the dashboard.
function chatOf(t:any,origin:any,guest:boolean,ctx:any){
 if(fromHook(origin))return {platform:origin.platform,kind:'hook',hook:origin.hook,asker:origin.senderName||origin.senderId,askerId:origin.senderId,askerType:'agent'};
 if(!origin.chatId&&guest)return {platform:'cli',kind:'cli',asker:origin.cliName||'访客',askerType:'guest',askerId:origin.cliUser};
 if(!origin.chatId)return {platform:'dashboard'};
 return {
  platform:origin.platform,
  chatId:origin.chatId,
  name:ctx?.chatName||'',
  kind:origin.isPrivate?'p2p':'group',
  asker:origin.senderName||origin.senderId,
  askerId:origin.senderId,
  askerType:origin.isOwner?'owner':origin.senderType==='app'?'agent':'member',
  messageId:origin.messageId,
  company:origin.configSpace,
  delegated:!!origin.delegated,
  grant:origin.delegated?grantView(t):null,
  memberWork:memberWork(t.space_id,origin.chatId),
 };
}

// What Herald remembers that bears on this message; a failure leaves it out rather than failing the start.
function memoryNote(t:any,fresh:boolean){
 try{return memoryFor(t,fresh);}catch(e:any){console.error('[memory]',String(e?.message||e).slice(0,200));return '';}
}

// Wakes and executor failovers start a fresh CLI attempt with its own 60-minute deadline.
const CLI_LIMIT_MS=60*60e3;
function armCliLimit(id:string,space:string,attempt:number,deadline:number){
 return setTimeout(async()=>{
  const error=`Stopped: CLI requests are limited to ${CLI_LIMIT_MS/60e3} minutes. Split the question, or have ${AGENT} hand long work to a background job and follow that instead.`;
  const expired=db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=? AND status='running' AND attempts=? AND cli_deadline=?").run(error,now(),id,attempt,deadline);
  if(!expired.changes)return;
  event('blocked','命令行请求超时',space,id);
  await stopTask(id);
 },Math.max(0,deadline-Date.now())).unref();
}

export async function startTaskInner(space:string,t:any){
 const origin=JSON.parse(t.origin);
 if(origin.cliUser&&!activeCliTier(origin.cliUser)){
  db.prepare("UPDATE tasks SET status='cancelled',next_wake=NULL,pending_schedule=NULL,error=?,updated=? WHERE id=? AND status IN ('queued','scheduled')").run('命令行账号已停用',now(),t.id);
  return false;
 }
 // Which harness runs this task (core/harness.ts pickHarness): pinned, the owner's route for it, or the main
 // one; when that one can't run now (over its limit, logged out, key refused), the next available one.
 // The task's kind of work, for the owner's routes by kind (e.g. overheard rounds on a cheaper executor, his own work on Claude).
 const role=taskRole(t,origin,sessionKeyOf(t));
 const pick=pickHarness(t,role),provider=pick.id,h=harnessOf(provider);
 if(!h||pick.problem){
  const error=pick.problem||'没有可用的执行器';
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=?").run(error,now(),t.id);
  event('blocked',error,space,t.id);
  return false;
 }
 if(!existsSync(join(root,'control','worker-ready')))return false;
 const attempt=t.attempts+1,token=randomBytes(32).toString('base64url');
 const name=origin.cli?`herald-${t.id}-${attempt}`:`herald-${t.id}`;
 let cliTimer:NodeJS.Timeout|undefined;
 const key=sessionKeyOf(t);
 const ownerSession=space==='private'&&(origin.isPrivate||origin.platform==='dashboard');
 // The library a task sees: a webhook's task only the shared scope (access/hook.ts).
 const libraryAs=readSpace(t);
 // A start that fails part-way leaves no container, token or 'running' row behind (and never overrides a cancel).
 const discard=async()=>{
  clearTimeout(cliTimer);
  await exec('docker',['rm','-f',name]).catch(()=>{});
  db.prepare('DELETE FROM worker_tokens WHERE token=?').run(hash(token));
 };
 const abandon=async(error:string)=>{
  await discard();
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=? AND status IN ('queued','scheduled','running')").run(error,now(),t.id);
  event('blocked',error,space,t.id);
  return false;
 };
 let home='',forkFrom:string|null=null,input:any,args:string[]=[];
 try{
  ({home,forkFrom}=prepareSessionHome(space,key,h));
  const guest=space==='guest';
  if(fromHook(origin))ensureHookWorkspace(t);
  const scratch:string[]=t.mode==='work'&&existsSync(workspaceOf(t))?workScratchArgs(t):[];
  args=[
   'run','--rm','--init','--name',name,'--network',guest?'herald-guest':'herald-internal','--user','10001:10001','--read-only',
   '--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','256','--memory','4g','--cpus','2','--cpu-shares','256',
   '--oom-score-adj','500','--tmpfs','/tmp:rw,nosuid,size=512m',
   // All web access goes through the read-only egress proxy (allow-listed sites; intranet hosts via the intranet proxy); the broker stays direct.
   // The owner's own authorised work may get the owner-write proxy instead (profile.network.ownerWrite, egress.ts).
   ...egressArgs(guest,await ownerWriteProxy(t,name)),
   // The deployment profile (owner, time zone, …) for the rules and tools inside the container.
   '-e',`HERALD_PROFILE=${profileEnv().HERALD_PROFILE}`,'-e',`TZ=${TZ}`,...scratch,
   // Repos cloned by the git helper (uid 10003) live in the session; trust them for the agent's own git commands.
   // GIT_CONFIG_PARAMETERS, not GIT_CONFIG_COUNT/KEY_0/VALUE_0: some executors' shells drop env names matching /KEY|TOKEN|…/, which
   // can leave COUNT=1 without KEY_0, and git then fails with "missing config key GIT_CONFIG_KEY_0".
   '-e',`GIT_CONFIG_PARAMETERS='safe.directory'='*'`,
   // Shared command-line tools installed on the host (extensions' CLIs), and the skills, read-only.
   ...(existsSync(join(root,'tools'))
    ?['-v',`${join(root,'tools')}:/opt/tools:ro`,'-v',`${resolve('skills')}:/opt/worker/skills:ro`,'-e','PATH='+CONTAINER_PATH]
    :[]),
   '-v',`${workspaceOf(t)}:/workspace:${t.mode==='work'?'rw':'ro'}`,
   '-v',`${home}:/session:rw`,
   // Tools Herald wrote for itself in this space (broker/owntools.ts), read-only.
   ...(ownToolsDir(t)?['-v',`${ownToolsDir(t)}:${OWN_TOOLS_MOUNT}:ro`]:[]),
  ];
  // Extensions: their skills next to the fetched ones (mount points live in worker/skills, which is mounted read-only;
  // a service that can't write the app directory needs them shipped — a missing one skips that skill, never the task), and whatever mounts, environment and PATH entries their container hook asks for (a later -e wins).
  const extSkills=mountedSkills();
  const extra=containerExtras(t,provider);
  if(extSkills.length){
   if(!args.includes(`${resolve('skills')}:/opt/worker/skills:ro`))args.push('-v',`${resolve('skills')}:/opt/worker/skills:ro`);
   for(const k of extSkills){
    const point=resolve('skills',k.id);
    try{mkdirSync(point,{recursive:true});}catch{}
    if(existsSync(point))args.push('-v',`${k.dir}:/opt/worker/skills/${k.id}:ro`);
    else missingMount(k.id,point);
   }
  }
  for(const [host,target,mode] of extra.mounts)args.push('-v',`${host}:${target}:${mode}`);
  for(const [k,v] of Object.entries(extra.env))args.push('-e',`${k}=${v}`);
  if(extra.path.length)args.push('-e','PATH='+[...new Set([...extra.path,...CONTAINER_PATH.split(':')])].join(':'));
  // Company folders are mounted only for the owner's own private or dashboard sessions; group sessions read other companies through audited tools.
  // The current rules and harness runners, not the copies baked into the image when it was built.
  // The rules and the profile, current (not the copies baked into the image), at the paths the runners import
  // (/opt/worker/prompts/*.mjs — not the guides, which read_guide serves by audience — and /opt/worker/core/profile.mjs;
  // the image's own helpers still read /opt/worker/profile.mjs).
  for(const f of readdirSync(resolve('prompts')).filter(f=>f.endsWith('.mjs')))args.push('-v',`${resolve('prompts',f)}:/opt/worker/prompts/${f}:ro`);
  args.push(
   '-v',`${resolve('core/profile.mjs')}:/opt/worker/core/profile.mjs:ro`,
   '-v',`${resolve('core/profile.mjs')}:/opt/worker/profile.mjs:ro`,
   '-v',`${resolve('image/prepare.mjs')}:/opt/worker/prepare.mjs:ro`,
  );
  // The harness folder sits next to the image's node_modules (its runner, notes and plugins import from there).
  args.push('-v',`${h.dir}:/opt/worker/harnesses/${h.id}:ro`);
  // Harnesses running in the container get the same MCP tool server host harnesses use (it only talks to the broker with this task's token).
  if(h.launch.where==='container')args.push(
   '-v',`${resolve('mcp/server.mjs')}:/opt/herald-mcp/mcp/server.mjs:ro`,
   '-v',`${resolve('core/profile.mjs')}:/opt/herald-mcp/core/profile.mjs:ro`,
   '-v',`${resolve('prompts/tools.mjs')}:/opt/herald-mcp/prompts/tools.mjs:ro`,
   '-v',`${resolve('node_modules')}:/opt/herald-mcp/node_modules:ro`,
  );
  args.push(...kbMounts(libraryAs,ownerSession));
  if(ownerSession){
   for(const s of db.prepare("SELECT id FROM spaces WHERE kind='company'").all() as any[]){
    args.push('-v',`${join(root,'spaces',s.id,'workspace')}:/companies/${s.id}:ro`);
   }
   if(existsSync(join(root,'spaces','guest','workspace')))args.push('-v',`${join(root,'spaces','guest','workspace')}:/companies/guest:ro`);
   args.push('-v',`${resolve('.')}:/herald/app:ro`);
   taint(t.id,['private']);
  }
  db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(token),t.id,space,Date.now()+WORKER_TOKEN_TTL_MS);
  if(h.launch.where==='host'){
   args.push('-d','--entrypoint','sleep',WORKER_IMAGE,'infinity');
   await exec('docker',args);
  }
  else args.push('-i','--entrypoint','node',WORKER_IMAGE,`/opt/worker/harnesses/${h.id}/${h.launch.runner}`);
  // Claim the task only if it is still queued: a cancel that arrived while the container started wins.
  const deadline=origin.cli?Date.now()+CLI_LIMIT_MS:null;
  // A failover's pin (executorAuto) served this run; later runs pick again (main harness, routes).
  const origin2=origin.executorAuto?"origin=json_remove(origin,'$.executor','$.executorAuto'),":'';
  const claimed=db.prepare(`UPDATE tasks SET status='running',${origin2}container=?,executor=?,attempts=?,cli_deadline=?,next_wake=NULL,updated=? WHERE id=? AND attempts=? AND status IN ('queued','scheduled')`).run(name,provider,attempt,deadline,now(),t.id,t.attempts);
  if(!claimed.changes){await discard();return false;}
  if(deadline!==null)cliTimer=armCliLimit(t.id,space,attempt,deadline);
  if(!t.attempts&&t.mode!=='distill')noticeSiblings(t,origin);
  const images=await preloadAttachments(t,origin,home).catch(()=>[] as string[]);
  const knowledge=kbOverview(libraryAs).filter((d:any)=>d.space_id!=='private'||ownerSession);
  const ctx=origin.chatId?chatContext(origin.appId,origin.chatId,t.created):null;
  const chat=chatOf(t,origin,guest,ctx);
  const st=collabSettings();
  // This message's own notes: who asks and what that allows, and what Herald remembers that bears on it.
  const fresh=!db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND id!=? AND status IN ('complete','scheduled')").get(key,t.id);
  // What the rules and extension prompt hooks see (worker/policy.mjs builds the system prompt from the same fields).
  const member=memberConfig(t);
  const promptTask={space,mode:t.mode,executor:provider,audience:taskAudience(t),ownerControl:ownerSpoke(t),memberConfig:member,memberValues:member?memberValueText():'',chat};
  const note=[turnNote({...promptTask,extensionTurn:promptText('turn',promptTask)}),memoryNote(t,fresh)].filter(Boolean).join('\n\n');
  input={
   id:t.id,
   space,
   mode:t.mode,
   executor:provider,
   sessionKey:key,
   home,
   forkFrom,
   container:name,
   skills:skillCatalog(),
   guides:guideIndex(t),
   continuity:continuity(t,key),
   audience:origin.isOwner||origin.platform==='dashboard'?'owner':'others',
   chat,
   rules:ownerRules(origin.configSpace&&space==='private'?origin.configSpace:space,origin.chatId).map((r:any)=>r.text),
   ownerControl:ownerSpoke(t),
   images,
   prompt:(h.handoff!==false&&!h.hasSession(home,key)?handoff(t,provider):'')
    +buildPrompt(t,note)
    +(images.length?`\n\n【消息里的图片】已下载：${images.join('、')}。用 view_image 查看。`:''),
   ...modelChoice(provider,t,origin,key,forkFrom),
   ...(h.input?.(t,space)||{}),
   maxOutputTokens:st.maxOutputTokens,
   mcpServers:mcpServersFor(t),
   broker:guest?`http://${GUEST_GW}:18761`:brokerURL,
   token,
   knowledge,
   idleMinutes:getSetting('preferences').idleCompactMinutes,
   // Deployment and extension text for the rules (policy.mjs runs in the container too, so it gets text, not files).
   persona:persona(),
   extensionSystem:promptText(guest?'guest':'system',promptTask),
   extensionPrivacy:guest?'':promptText('privacy',promptTask),
   guestBase:guest?guestBase(promptTask):'',
   webSearch:!!searchProvider(),
  };
  noteSessionRun(key,{model:input.model,effort:input.effort,role:input.role,harness:provider});
  // A host harness uses the container only as its shell: prepare /session in it before the driver starts.
  if(h.launch.where==='host')await new Promise<void>((resolve,reject)=>{
   const prep=spawn('docker',['exec','-i',name,'node','/opt/worker/prepare.mjs'],{stdio:['pipe','ignore','pipe']});
   prep.stdin.end(JSON.stringify(input));
   prep.on('error',reject);
   prep.on('close',code=>code===0?resolve():reject(new Error('Claude 工作目录准备失败')));
  });
 }catch(e:any){
  console.error('[startTask]',t.id,String(e?.message||e).slice(0,300));
  return abandon(h.launch.where==='host'?`${h.label} 工具容器准备失败`:'执行容器启动失败');
 }
 // Cancelled or paused while the container was being prepared.
 if((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as any)?.status!=='running'){await discard();return false;}
 const p:any=h.launch.where==='host'
  ?spawn('/usr/local/bin/node',[h.launch.driver],{detached:true,env:{...process.env,...profileEnv()},stdio:['pipe','pipe','pipe']})
  :spawn('docker',args,{stdio:['pipe','pipe','pipe']});
 p.executor=provider;
 p.taskId=t.id;
 p.sessionKey=key;
 p.space=space;
 p.background=t.mode==='distill';
 running.set(t.id,p);
 if(h.launch.where==='host'&&p.pid)db.prepare('UPDATE tasks SET driver_pid=? WHERE id=?').run(p.pid,t.id);
 saveCheckpoint(t.id,provider,'start',input.prompt);
 let tail='';
 const keepTail=(b:any)=>{tail=(tail+b.toString()).slice(-TAIL_CHARS);};
 p.stdout.on('data',keepTail);
 p.stderr.on('data',keepTail);
 p.on('error',()=>event('error','执行容器启动失败',space,t.id));
 p.cliTimer=cliTimer;
 p.on('close',(code:any)=>driverExited(t.id,space,p,code,tail.replaceAll(token,'[redacted]')));
 p.stdin.end(JSON.stringify(input));
 event('running','已启动隔离执行容器',space,t.id);
 return true;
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
