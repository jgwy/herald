import {t as tr} from '../i18n/server.ts';
import {delegatedTask} from '../access/who.ts';
// What a task container is given: egress proxies and CA (egressArgs), the worker image and PATH, scratch space, the
// chat context and memory notes, and the CLI time limit. Part of the scheduler facade (scheduler.ts).
import {instance} from '../instance.ts';
import {event} from '../store.ts';
import {chownSync, existsSync, mkdirSync, readdirSync, openSync, closeSync, constants, lstatSync, unlinkSync, rmdirSync, readlinkSync} from 'node:fs';
import {ensureDirIn} from '../container/files.ts';
import {db, now, root} from '../store.ts';
import {memoryFor} from '../knowledge/memory.ts';
import {join} from 'node:path';
import {AGENT} from '../profile.mjs';
import {fromHook, grantView} from '../access/index.ts';
import {running, stopTask} from './lifecycle.ts';
// Friends' tasks run on their own internal network (herald-guest): only the read-only egress proxy and a broker relay
// are reachable there, never the intranet proxy, the server-tool proxy or the git forwarder.
export const EGRESS=`http://${instance.proxy}:8080`;
export const GUEST_EGRESS=`http://${instance.proxyGuest}:8080`;
export const GUEST_GW=instance.guestGateway;
export const CA=join(root,'egress','ca-bundle.pem');
const PROXY_VARS=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'];
const CA_VARS=['SSL_CERT_FILE','CURL_CA_BUNDLE','REQUESTS_CA_BUNDLE','GIT_SSL_CAINFO','PIP_CERT','NODE_EXTRA_CA_CERTS'];
export function egressArgs(guest=false,proxyOverride=''){
 const proxy=proxyOverride||(guest?GUEST_EGRESS:EGRESS);
 const gw=guest?GUEST_GW:[...new Set([instance.gateway,instance.brokerHost])].join(',');
 const env=PROXY_VARS.flatMap(k=>['-e',`${k}=${proxy}`]).concat([
  '-e',`NO_PROXY=${gw},localhost,127.0.0.1`,
  '-e',`no_proxy=${gw},localhost,127.0.0.1`,
  '-e','NODE_USE_ENV_PROXY=1',
 ]);
 if(!existsSync(CA))return env;
 return env.concat(['-v',`${CA}:/etc/herald-ca.pem:ro`,...CA_VARS.flatMap(k=>['-e',`${k}=/etc/herald-ca.pem`])]);
}
// Copies notes.md from another session of the same conversation into a freshly created session folder.
// The task image (deploy/worker/Dockerfile); HERALD_IMAGE names another build, e.g. a new tag being tried.
export const WORKER_IMAGE=process.env.HERALD_IMAGE||'herald-worker:0.1.0';
// Keep trusted shims first. User environments follow the image's system binaries.
export const CONTAINER_PATH='/opt/python/bin:/opt/worker/node_modules/.bin:/usr/local/bin:/usr/bin:/bin';
export function containerPath(extra:{path:string[],appendPath:string[]}) {
 return [...new Set([...extra.path,...CONTAINER_PATH.split(':'),...extra.appendPath])].join(':');
}
// Lifetime of a task's broker token.
export const WORKER_TOKEN_TTL_MS=7*86400e3;
// Scratch files in a work task's /workspace/.tmp older than this are cleared when the task starts.
const SCRATCH_MAX_AGE_MS=86400e3;
// How much of the executor's stdout/stderr is kept for the blocked message when it exits without a result.
export const TAIL_CHARS=3000;

// Keep every cleanup step relative to an open directory, including nested
// children. Never walk a symlink in a workspace controlled by a task.
function sweepScratch(path: string, expected: string, cutoff: number, budget: {left:number}, depth = 0) {
 if (depth > 32 || budget.left <= 0) return;
 const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
 try {
  const base = '/proc/self/fd/' + fd;
  if (readlinkSync(base) !== expected) return;
  for (const name of readdirSync(base)) {
   if (--budget.left < 0) break;
   const child = join(base,name);
   try {
    const stat = lstatSync(child);
    if (stat.mtimeMs >= cutoff) continue;
    if (stat.isDirectory()) {
     sweepScratch(child,join(expected,name),Infinity,budget,depth+1);
     rmdirSync(child);
    } else unlinkSync(child);
   } catch { /* Active tasks can move or remove entries concurrently. */ }
  }
 } finally { closeSync(fd); }
}

export function workScratchArgs(ws:string):string[]{
 try{
  const dir=ensureDirIn(ws,'.tmp');
  if (process.platform==='linux') sweepScratch(dir.path,dir.real,Date.now()-SCRATCH_MAX_AGE_MS,{left:2048});
  return ['-e','TMPDIR=/workspace/.tmp'];
 }catch{return [];}
}

// Scoped workspaces are created lazily before the first container mount.
export function ensureTaskWorkspace(dir:string){
 mkdirSync(dir,{recursive:true,mode:0o770});
 try{chownSync(dir,10001,10001);}catch{/* Deployment pre-creates ownership; no privilege escalation from the service. */}
}

// Who is asking, as the rules and the prompt see it: a CLI guest, an outside agent through a webhook, a chat member, or the dashboard.
export function chatOf(t:any,origin:any,guest:boolean,ctx:any){
 if(fromHook(origin))return {platform:origin.platform,kind:'hook',hook:origin.hook,asker:origin.senderName||origin.senderId,askerId:origin.senderId,askerType:'agent'};
 if(!origin.chatId&&guest)return {platform:'cli',kind:'cli',asker:origin.cliName||tr("Guest", "访客"),askerType:'guest',askerId:origin.cliUser};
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
  delegated:delegatedTask(t),
  grant:delegatedTask(t)?grantView(t):null,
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
  event('blocked',tr("CLI request timed out.", "命令行请求超时"),space,id);
  await stopTask(id);
 },Math.max(0,deadline-Date.now())).unref();
}
