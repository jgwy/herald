// What a task container is given: egress proxies and CA (egressArgs), the worker image and PATH, scratch space, the
// chat context and memory notes, and the CLI time limit. Part of the scheduler facade (scheduler.ts).
import {event} from '../store.ts';
import {chownSync, existsSync, mkdirSync, readdirSync, rmSync, statSync} from 'node:fs';
import {db, now, root} from '../store.ts';
import {memoryFor} from '../knowledge/memory.ts';
import {join} from 'node:path';
import {workspaceOf} from '../container/files.ts';
import {AGENT} from '../profile.mjs';
import {fromHook, grantView, memberWork} from '../access/index.ts';
import {running, stopTask} from './lifecycle.ts';
// Friends' tasks run on their own internal network (herald-guest): only the read-only egress proxy and a broker relay
// are reachable there, never the intranet proxy, the server-tool proxy or the git forwarder.
export const EGRESS='http://172.30.77.60:8080';
export const GUEST_EGRESS='http://172.30.78.60:8080';
export const GUEST_GW='172.30.78.1';
export const CA=join(root,'egress','ca-bundle.pem');
const warnedMounts=new Set<string>();
export function missingMount(id:string,point:string){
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
// The task image (image/Dockerfile); HERALD_IMAGE names another build, e.g. a new tag being tried.
export const WORKER_IMAGE=process.env.HERALD_IMAGE||'herald-worker:0.1.0';
// The container's PATH: the image's own. Extensions put their tool folders under <data>/tools (mounted at /opt/tools)
// and add them in front through containerExtras().path.
export const CONTAINER_PATH='/opt/python/bin:/opt/worker/node_modules/.bin:/usr/local/bin:/usr/bin:/bin';
// Lifetime of a task's broker token.
export const WORKER_TOKEN_TTL_MS=7*86400e3;
// Scratch files in a work task's /workspace/.tmp older than this are cleared when the task starts.
const SCRATCH_MAX_AGE_MS=86400e3;
// How much of the executor's stdout/stderr is kept for the blocked message when it exits without a result.
export const TAIL_CHARS=3000;

// /tmp is a 512 MB tmpfs: work tasks put temp files and package caches on the workspace disk (CPU torch installs
// do not fit in /tmp). Temp files older than a day are cleared at start.
export function workScratchArgs(t:any):string[]{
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
export function ensureHookWorkspace(t:any){
 const dir=workspaceOf(t);
 mkdirSync(dir,{recursive:true,mode:0o770});
 try{chownSync(dir,10001,10001);}catch{/* Deployment pre-creates ownership; no privilege escalation from the service. */}
}

// Who is asking, as the rules and the prompt see it: a CLI guest, an outside agent through a webhook, a chat member, or the dashboard.
export function chatOf(t:any,origin:any,guest:boolean,ctx:any){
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
export function memoryNote(t:any,fresh:boolean){
 try{return memoryFor(t,fresh);}catch(e:any){console.error('[memory]',String(e?.message||e).slice(0,200));return '';}
}

// Wakes and executor failovers start a fresh CLI attempt with its own 60-minute deadline.
export const CLI_LIMIT_MS=60*60e3;
export function armCliLimit(id:string,space:string,attempt:number,deadline:number){
 return setTimeout(async()=>{
  const error=`Stopped: CLI requests are limited to ${CLI_LIMIT_MS/60e3} minutes. Split the question, or have ${AGENT} hand long work to a background job and follow that instead.`;
  const expired=db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=? AND status='running' AND attempts=? AND cli_deadline=?").run(error,now(),id,attempt,deadline);
  if(!expired.changes)return;
  event('blocked','命令行请求超时',space,id);
  await stopTask(id);
 },Math.max(0,deadline-Date.now())).unref();
}
