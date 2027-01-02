// Owner-write egress (opt-in, profile.network.ownerWrite): the owner's own authorised work (or work a write:web grant
// covers) may use any HTTP method
// (POST/PUT/PATCH/DELETE, websockets) to public hosts, e.g. "test the speed of these API keys", "call this webhook".
// A request from someone else that he approved himself gets it too, and so does members' work where he turned it on.
// Guests, Q&A, overheard rounds, webhooks and agents keep the read-only proxy.
// How it is enforced (deploy/egress/policy.py, EGRESS_MODE=owner, container herald-egress-owner at OWNER_EGRESS):
// - such a task's container gets HTTP(S)_PROXY=http://task:<token>@OWNER_EGRESS, a fresh random token per start;
// - the proxy accepts writes only when the token's hash is in grants.json (written here, mounted read-only into the
//   proxy) AND the request comes from that grant's container (its name resolved on the Docker network), so a token
//   copied into a shared folder is useless from any other container;
// - a grant lives while its task runs (pruned every 30 s); internal/private addresses and cloud metadata stay refused,
//   every write is logged by the proxy.
import {t as tr} from '../i18n/context.ts';
import {idleProxies} from './egress-idle.ts';
import {instance} from '../instance.ts';
import {createHash,randomBytes} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {connect} from 'node:net';
import {join} from 'node:path';
import {db, event, root} from '../store.ts';
import {profile} from '../profile.mjs';
import {authorizedWork, grantCovers, grantWrite, requestSource, taskAuthority, taskOrigin} from '../access/index.ts';

let proxies:ReturnType<typeof idleProxies>|undefined;
export function manageIdleEgress(busy:()=>boolean) {
 const timeout=profile.network?.egressIdleSeconds;
 if (timeout!=null && timeout!==0) proxies=idleProxies(timeout,busy);
 return ()=>proxies?.close();
}

export const OWNER_EGRESS=`${instance.proxyOwner}:8080`;
const DIR=join(root,'egress-owner'),FILE=join(DIR,'grants.json');
type Grant={hash:string,container:string,granted:number,expires:number};
const load=():Record<string,Grant>=>{try{return JSON.parse(readFileSync(FILE,'utf8'));}catch{return {};}};
function save(g:Record<string,Grant>){mkdirSync(DIR,{recursive:true,mode:0o755});const tmp=FILE+'.tmp';writeFileSync(tmp,JSON.stringify(g));chmodSync(tmp,0o644);renameSync(tmp,FILE);}// explicit chmod: the service's umask (077) would leave it unreadable to the proxy (uid 10002)
// Only the task's authorization and explicit network grants matter here. Executor
// selection, including a handover from listen to work, cannot create a grant.
function ownerWork(task: any) {
 const authority = taskAuthority(task);
 return authority === 'owner' || authority === 'approved'
  || (authority === 'delegated' && taskOrigin(task).senderType !== 'app');
}
function webGranted(task: any) {
 return !['overheard','hook'].includes(requestSource(task)) && grantCovers(task, 'web');
}
export const ownerWriteEligible = (task: any) => !!profile.network?.ownerWrite && task.space_id !== 'guest'
 && authorizedWork(task) && (ownerWork(task) || webGranted(task));
// The proxy is only started when the profile switch is on (deploy/egress/run.sh); a task is never pointed at a proxy
// that does not answer (it would lose all web access), so reachability is probed and cached for a minute.
let probe={at:0,ok:false};
function reachable():Promise<boolean>{
 if(Date.now()-probe.at<60e3)return Promise.resolve(probe.ok);
 const [host,port]=OWNER_EGRESS.split(':');
 return new Promise(res=>{const s=connect({host,port:Number(port)});const done=(ok:boolean)=>{s.destroy();probe={at:Date.now(),ok};res(ok);};s.setTimeout(800,()=>done(false));s.once('connect',()=>done(true));s.once('error',()=>done(false));});
}
/** The proxy URL (with this start's credential) for an eligible task, or '' for the normal read-only proxy. */
export async function ownerWriteProxy(t:any,container=`${instance.prefix}-${t.id}`){
 if(!ownerWriteEligible(t))return '';
 if(proxies) {
  try { await proxies.ensure('owner'); }
  catch { event('egress',tr('Owner proxy unavailable. Using read-only access.','写入代理暂时不可用，本轮只开放只读访问。'),t.space_id,t.id);return ''; }
 } else if(!await reachable()){event('egress',`已开启 network.ownerWrite，但写入代理 ${instance.prefix}-egress-owner 未运行（deploy/egress/run.sh），本任务仍用只读代理`,t.space_id,t.id);return '';}
 // Through a grant alone: one use of it per start, within its daily limits and in the brief's list.
 if(!ownerWork(t)){
  try{grantWrite(t,'web','出站写代理（本轮）');}
  catch(e:any){event('egress',`write:web 授权本轮未生效：${String(e?.message).slice(0,160)}`,t.space_id,t.id);return '';}
 }
 const token=randomBytes(24).toString('base64url'),g=prune(load());
 g[t.id]={hash:createHash('sha256').update(token).digest('hex'),container,granted:Date.now(),expires:Date.now()+7*86400e3};save(g);
 return `http://task:${token}@${OWNER_EGRESS}`;
}
// A grant is kept while its task runs (or is still starting: granted under 5 minutes ago).
function prune(g:Record<string,Grant>){
 for(const [id,x] of Object.entries(g)){const s:any=db.prepare('SELECT status FROM tasks WHERE id=?').get(id);
  if(x.expires<Date.now()||!(s?.status==='running'||(Date.now()-x.granted<300e3&&['queued','scheduled'].includes(s?.status))))delete g[id];}
 return g;
}
setInterval(()=>{try{if(!existsSync(FILE))return;const g=load(),n=Object.keys(g).length,p=prune(g);if(Object.keys(p).length!==n)save(p);}catch{/* Next pass. */}},30e3).unref();
/** Told to the task (buildPrompt) only when this start really got the owner-write proxy. */
export const ownerWriteNote=(t:any)=>ownerWriteEligible(t)&&load()[t.id]?'【网络】当前任务的容器经出口代理可以对公网用任何 HTTP 方法（POST/PUT/PATCH/DELETE、websocket），例如测 API key、调 webhook、提交数据；内网和云元数据地址照旧不通，每个写请求都有记录。代理凭据只在本容器、本轮任务内有效，别写进文件或消息。':'';

/** Wait for the chosen policy before creating a sandbox. Never fall back to direct access. */
export async function taskProxy(t:any,container:string) {
 const proxy=await ownerWriteProxy(t,container);
 if (!proxy && proxies) await proxies.ensure('read');
 return proxy;
}
