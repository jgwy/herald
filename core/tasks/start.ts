// Starting one task: pick the harness, build its container and input, claim the task and launch the executor (on the
// host or detached in its container). Part of the scheduler facade (scheduler.ts).
import {event} from '../store.ts';
import {guideIndex} from '../knowledge/library.ts';
import {buildPrompt, modelChoice, handoff, noteSessionRun, noticeSiblings, taskRole} from '../conversation/conversation.ts';
import {chatContext} from '../conversation/collab.ts';
import {existsSync, mkdirSync, readdirSync, rmSync} from 'node:fs';
import {collabSettings, db, getSetting, hash, now, ownerRules, root} from '../store.ts';
import {continuity, saveCheckpoint} from './continuity.ts';
import {harnessOf, pickHarness} from '../harness.ts';
import {memoryDirFor, memoryIndex, snapshotMemory} from '../knowledge/memory.ts';
import {turnNote} from '../../prompts/index.mjs';
import {spawn} from 'node:child_process';
import {join, resolve} from 'node:path';
import {kbMounts, kbOverview} from '../knowledge/kb.ts';
import {sessionKeyOf, workspaceOf} from '../container/files.ts';
import {preloadAttachments} from '../conversation/attachments.ts';
import {ownerWriteProxy} from '../container/egress.ts';
import {OWN_TOOLS_MOUNT, ownToolsDir} from '../broker/owntools.ts';
import {randomBytes} from 'node:crypto';
import {mountedSkills, skillCatalog} from '../knowledge/skills.ts';
import {mcpServersFor} from '../container/mcp.ts';
import {profileEnv, TZ} from '../profile.mjs';
import {containerExtras, guestBase, persona, promptText, searchProvider} from '../extensions.ts';
import {fromHook, memberConfig, memberValueText, ownerSpoke, readSpace, taint, taskAudience} from '../access/index.ts';
import {activeCliTier} from '../access/who.ts';
import {CLI_LIMIT_MS, CONTAINER_PATH, GUEST_GW, TAIL_CHARS, WORKER_IMAGE, WORKER_TOKEN_TTL_MS, armCliLimit, chatOf, egressArgs, ensureHookWorkspace, memoryNote, missingMount, workScratchArgs} from './container-env.ts';
import {cooldown, kick} from './dispatch.ts';
import {brokerURL, exec, running} from './lifecycle.ts';
import {INPUT_FILE, TASK_LABEL, driverExited, watchContainer, writeTaskInput} from './runs.ts';
import {freshenColdSession, prepareSessionHome} from './session-home.ts';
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
 const pick=pickHarness(t,role),executor=pick.id,h=harnessOf(executor);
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
 freshenColdSession(t);
 const sessionKey=sessionKeyOf(t);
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
  ({home,forkFrom}=prepareSessionHome(space,sessionKey,h));
  const guest=space==='guest';
  if(fromHook(origin))ensureHookWorkspace(t);
  const scratch:string[]=t.mode==='work'&&existsSync(workspaceOf(t))?workScratchArgs(t):[];
  args=[
   'run','--rm','--init','--name',name,'--label',`${TASK_LABEL}=${t.id}`,'--network',guest?'herald-guest':'herald-internal','--user','10001:10001','--read-only',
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
  const extra=containerExtras(t,executor);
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
  else {
   // Detached, so the run outlives a restart of this service (recoverTasks adopts it); kept after exit (no --rm) until
   // its log tail is read. The task (with its token) is a file only the task user can read, not stdin.
   args.splice(args.indexOf('--rm'),1);
   args.push('-d','-e',`HERALD_INPUT=/session/${INPUT_FILE}`,'--entrypoint','node',WORKER_IMAGE,`/opt/worker/harnesses/${h.id}/${h.launch.runner}`);
  }
  // Claim the task only if it is still queued: a cancel that arrived while the container started wins.
  const deadline=origin.cli?Date.now()+CLI_LIMIT_MS:null;
  // A failover's pin (executorAuto) served this run; later runs pick again (main harness, routes).
  const origin2=origin.executorAuto?"origin=json_remove(origin,'$.executor','$.executorAuto'),":'';
  const claimed=db.prepare(`UPDATE tasks SET status='running',${origin2}container=?,executor=?,attempts=?,cli_deadline=?,next_wake=NULL,run_started=?,heartbeat_at=?,updated=? WHERE id=? AND attempts=? AND status IN ('queued','scheduled')`).run(name,executor,attempt,deadline,now(),now(),now(),t.id,t.attempts);
  if(!claimed.changes){await discard();return false;}
  if(deadline!==null)cliTimer=armCliLimit(t.id,space,attempt,deadline);
  if(!t.attempts&&t.mode!=='distill')noticeSiblings(t,origin);
  const images=await preloadAttachments(t,origin,home).catch(()=>[] as string[]);
  const knowledge=kbOverview(libraryAs).filter((d:any)=>d.space_id!=='private'||ownerSession);
  const ctx=origin.chatId?chatContext(origin.appId,origin.chatId,t.created):null;
  const chat=chatOf(t,origin,guest,ctx);
  const st=collabSettings();
  // This message's own notes: who asks and what that allows, and what Herald remembers that bears on it.
  const fresh=!db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND id!=? AND status IN ('complete','scheduled')").get(sessionKey,t.id);
  // What the rules and extension prompt hooks see (worker/policy.mjs builds the system prompt from the same fields).
  const member=memberConfig(t);
  const promptTask={space,mode:t.mode,executor,audience:taskAudience(t),ownerControl:ownerSpoke(t),memberConfig:member,memberValues:member?memberValueText():'',chat};
  const memoryDir=memoryDirFor(t);
  try{snapshotMemory(memoryDir,t.id);}catch(e:any){console.error('[memory snapshot]',String(e?.message||e).slice(0,200));}
  // Once per conversation (its first turn): resumed turns already have it, and it is up to 25k characters.
  const kept=!h.nativeMemory&&fresh?memoryIndex(memoryDir):'';
  const keptNote=kept?`【你的长期记忆（MEMORY.md，只读）】\n${kept}`:'';
  const note=[turnNote({...promptTask,extensionTurn:promptText('turn',promptTask)}),memoryNote(t,fresh),keptNote].filter(Boolean).join('\n\n');
  input={
   id:t.id,
   space,
   mode:t.mode,
   executor,
   sessionKey,
   memoryDir,
   home,
   forkFrom,
   container:name,
   skills:skillCatalog(),
   guides:guideIndex(t),
   continuity:continuity(t,sessionKey),
   audience:origin.isOwner||origin.platform==='dashboard'?'owner':'others',
   chat,
   rules:ownerRules(origin.configSpace&&space==='private'?origin.configSpace:space,origin.chatId).map((r:any)=>r.text),
   ownerControl:ownerSpoke(t),
   images,
   prompt:(h.handoff!==false&&!h.hasSession(home,sessionKey)?handoff(t,executor):'')
    +buildPrompt(t,note)
    +(images.length?`\n\n【消息里的图片】已下载：${images.join('、')}。用 view_image 查看。`:''),
   ...modelChoice(executor,t,origin,sessionKey,forkFrom),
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
  noteSessionRun(sessionKey,{model:input.model,effort:input.effort,role:input.role,harness:executor});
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
 if(h.launch.where!=='host'){
  try{
   writeTaskInput(home,input);
   await exec('docker',args);
  }catch(e:any){
   console.error('[startTask]',t.id,String(e?.message||e).slice(0,300));
   rmSync(join(home,INPUT_FILE),{force:true});
   return abandon('执行容器启动失败');
  }
  const w=watchContainer(name,{executor,taskId:t.id,sessionKey,space,background:t.mode==='distill'});
  w.cliTimer=cliTimer;
  running.set(t.id,w);
  w.on('close',(code:any,tail:string)=>driverExited(t.id,space,w,code,String(tail||'').replaceAll(token,'[redacted]')));
  saveCheckpoint(t.id,executor,'start',input.prompt);
  event('running','已启动隔离执行容器',space,t.id);
  return true;
 }
 const p:any=spawn('/usr/local/bin/node',[h.launch.driver],{detached:true,env:{...process.env,...profileEnv()},stdio:['pipe','pipe','pipe']});
 p.executor=executor;
 p.taskId=t.id;
 p.sessionKey=sessionKey;
 p.space=space;
 p.background=t.mode==='distill';
 running.set(t.id,p);
 if(h.launch.where==='host'&&p.pid)db.prepare('UPDATE tasks SET driver_pid=? WHERE id=?').run(p.pid,t.id);
 saveCheckpoint(t.id,executor,'start',input.prompt);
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
