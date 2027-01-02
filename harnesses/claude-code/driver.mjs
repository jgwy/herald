// Claude Code driver: runs one task round with the `claude` CLI and reports back to the control service.
// Reads the task as JSON on stdin; prepares a private config folder in /dev/shm (restored account login and session,
// MCP config, settings, system prompt), spawns Claude Code in stream-json mode, forwards checkpoints while it works,
// then posts /result (or /failure) to the broker. Compact mode (task.compact) runs /compact and prints {ok,…} instead.
// Runs as root; nothing is exported. Sections: broker calls, trace export into /session, the shared-login lock, the run.
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {
 statSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,readdirSync,realpathSync,readlinkSync,
 openSync,closeSync,fstatSync,fchownSync,fchmodSync,ftruncateSync,renameSync,constants as fsc,
} from 'node:fs';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {restoreAccount,saveAccount,restoreClaudeSession,saveClaudeSession,claudeEnv,storedCredentials,credentialsExpiry} from './vault.ts';
import {CLAUDE_BIN} from './bin.ts';
import {AGENT, containerMcpCommand, instanceShmDir, lineDiff, profileEnv, root, systemFor, updateNote} from '../../core/sdk-base.ts';
import {notes} from './notes.mjs';
const exec=promisify(execFile);
let raw='';
for await(const b of process.stdin)raw+=b;
const task=JSON.parse(raw);
const config=mkdtempSync(instanceShmDir('claude-run-'));
writeFileSync(config+'.pid',String(process.pid),{mode:0o600});
const cwd=join(root,'control','claude-workspaces',String(task.sessionKey).split('~')[0]);
mkdirSync(cwd,{recursive:true,mode:0o700});
const sessionFile=join(config,'herald-session.json');
/** uid/gid of the worker user inside task containers (owner of what the driver writes into /session). */
const WORKER_UID=10001;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// Retried while the control service restarts (connection refused = never delivered); see core/mcp/server.mjs.
const refused=e=>e?.cause?.code==='ECONNREFUSED'||e?.code==='ECONNREFUSED';
const API_RETRIES=90,API_RETRY_MS=2000;
const api=async(path,body)=>{
 for(let i=0;;i++){
  try{return await apiOnce(path,body);}
  catch(e){if(!refused(e)||i>=API_RETRIES)throw e;await sleep(API_RETRY_MS);}
 }
};
const apiOnce=async(path,body)=>{
 const r=await fetch(task.broker+path,{
  method:'POST',
  headers:{authorization:`Bearer ${task.token}`,'content-type':'application/json'},
  body:JSON.stringify(body),
 });
 const d=await r.json();
 if(!r.ok)throw Error(d.error||(task.locale === 'en' ? `${AGENT} request failed` : `${AGENT} 请求失败`));
 return d;
};
let cli,interrupted=false,finished=false,checkpointPromise=Promise.resolve(),contextTokens=0;

// This run's slice of Claude Code's native session log, copied to /session/trace/ so the agent can hand over a real
// trace of its work; earlier conversation turns are left out.
const runStart=new Date().toISOString();
const traceFile=task.home&&join(task.home,'trace',`${task.id}-${runStart.replace(/[-:]/g,'').slice(0,15)}.jsonl`);
// /session is writable by the agent, which can plant symlinks there; this driver runs as root, so it creates folders and
// files in it only through descriptors whose real path it has checked.
const realOf=fd=>readlinkSync(`/proc/self/fd/${fd}`);
function sessionDir(rel){
 let path=task.home,real=realpathSync(task.home);
 for(const part of rel.split('/')){
  path=join(path,part);
  real=join(real,part);
  try{mkdirSync(path);}catch(e){if(e.code!=='EEXIST')throw e;}
  const fd=openSync(path,fsc.O_RDONLY|fsc.O_DIRECTORY|fsc.O_NOFOLLOW);
  try{
   if(realOf(fd)!==real)throw Error('trace folder is not a plain folder');
   fchownSync(fd,WORKER_UID,WORKER_UID);
   fchmodSync(fd,0o770);
  }finally{closeSync(fd);}
 }
 return {path,real};
}
function sessionWrite(dirRel,name,data){
 const dir=sessionDir(dirRel);
 const fd=openSync(join(dir.path,name),fsc.O_WRONLY|fsc.O_CREAT|fsc.O_NOFOLLOW|fsc.O_NONBLOCK,0o660);
 try{
  if(realOf(fd)!==join(dir.real,name)||!fstatSync(fd).isFile())throw Error('trace file is not a plain file');
  ftruncateSync(fd,0);
  writeFileSync(fd,data);
  fchownSync(fd,WORKER_UID,WORKER_UID);
  fchmodSync(fd,0o660);
 }finally{closeSync(fd);}
}
/** Log lines of this run (no timestamp counts as this run; unparsable lines are dropped). */
function linesOfThisRun(file){
 return readFileSync(file,'utf8').split('\n').filter(l=>{
  if(!l.trim())return false;
  try{const e=JSON.parse(l);return !e.timestamp||e.timestamp>=runStart;}catch{return false;}
 });
}
let lastTraceSig='',lastSubSigs=new Map();
function exportTrace(){
 try{
  if(!traceFile||task.compact)return;
  const id=JSON.parse(readFileSync(sessionFile,'utf8')).id;
  const projects=join(config,'projects');
  if(!existsSync(projects))return;
  for(const d of readdirSync(projects)){
   const f=join(projects,d,id+'.jsonl');
   if(!existsSync(f))continue;
   const st=statSync(f),sig=`${f}:${st.size}:${st.mtimeMs}`;
   // Subagents (Agent tool) keep their own clean transcripts: the trace to submit for work a solver subagent did.
   const subs=join(projects,d,id,'subagents');
   if(existsSync(subs)){
    for(const a of readdirSync(subs).filter(x=>x.endsWith('.jsonl'))){
     const sp=join(subs,a),sst=statSync(sp),ssig=`${sst.size}:${sst.mtimeMs}`;
     if(lastSubSigs.get(sp)===ssig)continue;
     sessionWrite('trace/subagents',`${task.id.slice(0,8)}-${a}`,readFileSync(sp));
     lastSubSigs.set(sp,ssig);
    }
   }
   if(sig===lastTraceSig)return;
   const lines=linesOfThisRun(f);
   lastTraceSig=sig;
   if(!lines.length)return;
   sessionWrite('trace',traceFile.split('/').pop(),lines.join('\n')+'\n');
   return;
  }
 }catch{}
}
function checkpoint(kind,text){
 checkpointPromise=checkpointPromise.then(()=>api('/checkpoint',{executor:'claude-code',kind,text})).catch(()=>{});
}
process.on('SIGTERM',()=>{interrupted=true;cli?.kill('SIGTERM');});

// One Claude login is shared by every task. Its refresh token rotates when Claude Code refreshes, so two runs starting
// together each refresh with the same token and the second is rejected. Startup (restore → first CLI output, where a
// refresh happens) holds a cross-process lock, and only a run whose credentials actually changed saves them back —
// otherwise a run that started earlier would overwrite the newer token with its stale copy.
const LOCK=join(root,'control','claude-auth.lock');
/** Lock wait: up to 480 tries 250 ms apart (2 min); a lock older than 3 min is stale and broken. */
const LOCK_TRIES=480,LOCK_POLL_MS=250,LOCK_STALE_MS=180000;
let locked=false,restoredCreds='',auth=null;
async function lockAuth(){
 for(let i=0;i<LOCK_TRIES;i++){
  try{mkdirSync(LOCK);locked=true;return;}
  catch{
   try{if(Date.now()-statSync(LOCK).mtimeMs>LOCK_STALE_MS)rmSync(LOCK,{recursive:true,force:true});}catch{}
   await sleep(LOCK_POLL_MS);
  }
 }
}
function unlockAuth(){if(locked){locked=false;rmSync(LOCK,{recursive:true,force:true});}}
function credsNow(){try{return readFileSync(join(config,'.credentials.json'),'utf8');}catch{return '';}}
// Every run works on its own copy of the login. A refresh rotates the refresh token, so a copy left behind goes stale and,
// used later, can end the whole login ("OAuth session expired"). Runs share a refresh within seconds:
// a newer copy here is saved, a newer stored one replaces this run's copy if it hasn't refreshed itself; never older.
function saveIfRefreshed(status){
 const c=credsNow();
 if(!c||c===restoredCreds)return;
 const mine=credentialsExpiry(c),stored=credentialsExpiry(storedCredentials());
 // Unknown format (no expiresAt on either side): save as before.
 if(mine>stored||(!mine&&!stored))saveAccount(config,status);
 restoredCreds=c;
}
function adoptNewerLogin(){
 const c=credsNow(),s=storedCredentials();
 if(!c||c!==restoredCreds||!s||s===c||credentialsExpiry(s)<=credentialsExpiry(c))return;
 const file=join(config,'.credentials.json'),tmp=file+'.adopt';
 writeFileSync(tmp,s,{mode:0o600});
 renameSync(tmp,file);
 restoredCreds=s;
}
// `claude auth status` exits non-zero when logged out; the error must read as a login failure (authFailed in harness.ts)
// so the task moves to another harness instead of blocking on "Command failed: … auth status".
const authStatus=async()=>{
 let out;
 try{out=(await exec(CLAUDE_BIN,['auth','status'],{env:claudeEnv(config),cwd,timeout:30000})).stdout;}
 catch(e){out=e.stdout||'';if(!/loggedIn/.test(out))throw Error('Claude Code not logged in (auth status failed)');}
 return JSON.parse(out);
};

/** MCP servers from the deployment (config/mcp.json), for Claude Code's --mcp-config. */
function deploymentMcp(){
 const list=task.container?task.mcpServers||[]:[];
 return Object.fromEntries(list.map(m=>{
  if(m.url)return [m.name,{type:m.transport==='sse'?'sse':'http',url:m.url,headers:m.headers||{}}];
  return [m.name, containerMcpCommand(task.container, m)];
 }));
}
/** Claude Code's command line for this round. */
function cliArgs({allow,mcpPath,settings,promptPath,old,sessionId,fork}){
 const session=old?['--resume',sessionId,...(fork?['--fork-session']:[])]:['--session-id',sessionId];
 return [
  '--model',task.model||'claude-opus-5-5','--restricted','-p','--output-format','stream-json','--verbose',
  // Keep --tools fixed across modes so switching qa/work or memory settings never invalidates the prompt cache;
  // --allowedTools + dontAsk still enforce strict write isolation.
  '--tools','WebSearch,WebFetch,Agent,Read,Write,Edit','--allowedTools',allow.join(','),'--permission-mode','dontAsk','--permission-prompts','none',
  '--strict-mcp-config','--mcp-config',mcpPath,'--settings',settings,'--setting-sources','',
  ...(task.compact?[]:['--disable-slash-commands']),
  '--no-chrome','--system-prompt-file',promptPath,
  ...(task.effort?['--effort',task.effort]:[]),
  ...session,
 ];
}

try{
 await lockAuth();
 restoreAccount(config);
 restoredCreds=credsNow();
 restoreClaudeSession(config,task.sessionKey);
 auth=await authStatus();
 if(!auth.loggedIn||!['claude.ai','oauth_token'].includes(auth.authMethod))throw Error((task.locale === 'en' ? `Claude Code not logged in: sign in with a subscription. API billing fallback is disabled.` : 'Claude Code not logged in: 必须使用账号订阅登录；未启用 API 计费回退'));
 // Forks resume the busy conversation's last saved state as a new branch; forks share its working directory so Claude finds the transcript.
 let fork=false;
 if(!existsSync(sessionFile)&&task.forkFrom){
  restoreClaudeSession(config,task.forkFrom);
  fork=existsSync(sessionFile);
 }
 const saved=existsSync(sessionFile)?JSON.parse(readFileSync(sessionFile,'utf8')):null;
 // Rules and the prompt cache. A session keeps the system prompt it started with (its snapshot), so the cached
 // conversation behind it stays valid. When the rules changed since then (the owner's rules, or worker/policy.mjs),
 // only the changed lines are appended after this message ("规则更新"); a large change, or a session from before
 // snapshots existed, starts a fresh session with the current rules at the top (the hand-over record carries context).
 // Its own long-term memory (core memoryDirFor): Claude Code loads MEMORY.md itself; how to keep it is said here, since
 // the replaced system prompt drops Claude Code's own memory instructions.
 const memory=task.memoryDir?(task.locale === 'en' ? `\n\n[Persistent memory] Keep notes for this audience in ${task.memoryDir}. Keep one file per topic and an index in MEMORY.md with a one-line summary and link. Record lasting corrections, decisions and preferences as they arise. Update old entries and remove obsolete information. Exclude credentials and transient task details.` : `\n\n【长期记忆】你的长期记忆目录是 ${task.memoryDir}（和这位对象的其他对话共用）：MEMORY.md 是索引，每条一行（链接 + 一句话），每件事一个主题文件。对方纠正你、交代以后的做法、做了决定、告诉你以后用得上的事实时，当轮用 Write/Edit 记进去；已有的就更新，过时或错的就改掉或删掉。只记以后用得上的，不记这一轮的过程；凭据不记。`):'';
 const current=`${systemFor(task)}\n\n${notes(task)}${memory}\n`;
 let old=saved?.id&&typeof saved.system==='string'?saved:null,update='';
 if(old){
  const d=lineDiff(old.announced||old.system,current);
  if(d.size>Math.min(6000,current.length/2))old=null;
  else if(d.size)update=updateNote(d);
 }
 // No session to compact: leave through catch/finally (process.exit would skip removing the credentials folder).
 if(task.compact&&!old)throw Error('no-session');
 const sessionId=old?.id||randomUUID();
 const record={id:sessionId,system:old?old.system:current,announced:current};
 writeFileSync(sessionFile,JSON.stringify(record));

 // Herald's own MCP server, plus the deployment's (config/mcp.json): a command runs inside the task's container (its sandbox), a url directly.
 const own=deploymentMcp();
 const allow=['mcp__herald__*',...Object.keys(own).map(n=>`mcp__${n}__*`),'WebSearch','WebFetch','Agent'];
 const mcpPath=join(config,'mcp.json');
 const heraldMcp={
  command:'/usr/local/bin/node',
  args:[new URL('../../core/mcp/server.mjs',import.meta.url).pathname],
  env:{HERALD_MCP_CONFIG:JSON.stringify({broker:task.broker,token:task.token}),...profileEnv()},
 };
 writeFileSync(mcpPath,JSON.stringify({mcpServers:{herald:heraldMcp,...own}}),{mode:0o600});
 const settings=join(config,'herald-settings.json');
 if(task.memoryDir){
  mkdirSync(task.memoryDir,{recursive:true,mode:0o770});
  allow.push(`Read(/${task.memoryDir}/**)`,`Edit(/${task.memoryDir}/**)`);
 }
 const memorySettings=task.memoryDir?{autoMemoryEnabled:true,autoMemoryDirectory:task.memoryDir}:{autoMemoryEnabled:false};
 writeFileSync(settings,JSON.stringify({forceLoginMethod:'claudeai',permissions:{defaultMode:'dontAsk',allow},...memorySettings}));
 const promptPath=join(config,'system.txt');
 writeFileSync(promptPath,record.system);

 // Model chosen per task by the runtime (Opus 5.5 by default); never rely on the account default.
 const args=cliArgs({allow,mcpPath,settings,promptPath,old,sessionId,fork});
 const env={
  ...claudeEnv(config),
  CLAUDE_CODE_MAX_OUTPUT_TOKENS:String(task.maxOutputTokens||6000),
  MCP_TOOL_TIMEOUT:'3700000',
  ENABLE_TOOL_SEARCH:'false',
 };
 cli=spawn(CLAUDE_BIN,args,{cwd,env,stdio:['pipe','pipe','pipe']});
 let pending='',tail='',result;
 // Compact mode: Claude Code's own /compact summary format, run while the prompt cache is still warm.
 const prompt=task.compact?'/compact '+task.compactInstructions:update?`${task.prompt}\n\n${update}`:task.prompt;

 const onEvent=e=>{
  // Keep the snapshot with the id: dropping it would make every later message start a new session.
  if(e.session_id&&e.session_id!==record.id){
   record.id=e.session_id;
   writeFileSync(sessionFile,JSON.stringify(record));
  }
  if(e.type==='assistant'){
   const blocks=(e.message?.content||[]).filter(x=>x.type==='text'||x.type==='tool_use');
   if(blocks.length)checkpoint('assistant',JSON.stringify(blocks));
   const u=e.message?.usage;
   if(u)contextTokens=(u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0);
  }
  if(e.type==='result')result=e;
 };
 cli.stdout.on('data',b=>{
  // First output: the startup refresh (if any) has happened, so release the login lock.
  if(locked){try{saveIfRefreshed(auth);}catch{}unlockAuth();}
  pending+=b.toString();
  let n;
  while((n=pending.indexOf('\n'))>=0){
   const line=pending.slice(0,n);
   pending=pending.slice(n+1);
   let e;
   try{e=JSON.parse(line);}catch{continue;}
   onEvent(e);
  }
 });
 cli.stderr.on('data',b=>{tail=(tail+b.toString()).slice(-2000);});
 const timer=setInterval(()=>{try{saveClaudeSession(config,task.sessionKey);}catch{}try{saveIfRefreshed(auth);adoptNewerLogin();}catch{}exportTrace();},10000);
 const done=new Promise((resolve,reject)=>{cli.on('error',reject);cli.on('close',resolve);});
 cli.stdin.end(prompt);
 const code=await done;
 clearInterval(timer);
 await checkpointPromise;
 saveClaudeSession(config,task.sessionKey);
 exportTrace();
 try{saveIfRefreshed(await authStatus());}catch{}

 if(interrupted){
  checkpoint('interrupted',(task.locale === 'en' ? `Claude Code was interrupted. Session files and the tool history are available for the next harness.` : 'Claude Code 已中断，保留会话、已执行工具记录和文件，等待所选执行器接续。'));
  await checkpointPromise;
  process.exitCode=0;
 }
 else if(code!==0||!result||result.is_error){
  throw Error((task.locale === 'en' ? `Claude Code did not finish: ${String(result?.result||result?.errors?.join('; ')||tail||'No final result').slice(0,1500)}` : `Claude Code 未完成本轮：${String(result?.result||result?.errors?.join('; ')||tail||'没有完成结果').slice(0,1500)}`));
 }
 else if(task.compact){
  process.stdout.write(JSON.stringify({ok:true,contextTokens})+'\n');
  finished=true;
 }
 else{
  let schedule=null;
  try{
   const r=await exec('docker',['exec',task.container,'cat','/tmp/herald-schedule.json']);
   schedule=JSON.parse(r.stdout);
  }catch{}
  const usage={
   contextTokens,total:result.usage,costUsd:result.total_cost_usd,turns:result.num_turns,durationMs:result.duration_ms,
   model:task.model||null,effort:task.effort||null,
  };
  await api('/result',{executor:'claude-code',text:result.result??'',sessionId:result.session_id||sessionId,schedule,usage});
  finished=true;
 }
}catch(e){
 if(task.compact){
  process.stdout.write(JSON.stringify({ok:false,reason:String(e.message).slice(0,300)})+'\n');
  process.exitCode=1;
 }
 else if(!interrupted)await api('/failure',{error:String(e.message).split(task.token).join('[redacted]')}).catch(()=>{});
 process.exitCode=interrupted?0:1;
}
finally{
 // Persist any token rotation before releasing the session, including on interruption.
 if(auth)try{saveIfRefreshed(auth);}catch{}
 unlockAuth();
 try{saveClaudeSession(config,task.sessionKey);}catch{}
 if(task.container)await exec('docker',['stop','--time','5',task.container]).catch(()=>{});
 rmSync(config,{recursive:true,force:true});
 rmSync(config+'.pid',{force:true});
}
