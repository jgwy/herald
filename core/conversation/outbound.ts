// Everything Herald says: enqueue (every outgoing message, through the outbound leak check), outboundProblems,
// stripMarker, plainPaths, alreadySent (a final answer that repeats what send_message said), unbackedClaims,
// ownerDestination / notifyOwner. Part of the collab facade (collab.ts).
import {randomUUID} from 'node:crypto';
import {type RichMessage} from '../channel.ts';
import {db, credential, getSetting, event, now, root} from '../store.ts';
import {dirname, resolve} from 'node:path';
import {outboundRewrite} from '../extensions.ts';
import {AGENT, profile, CLI_KEY_RE} from '../profile.mjs';
import {isSupervisor} from '../access/index.ts';
import {MIN_COMPARED_BIGRAMS, bigrams, sharedShare} from './sent-checks.ts';
// ---- Outbound ----

export function ownerDestination(configSpace:string,platform:string,c:any){
 if(isSupervisor(configSpace,platform,c.appId)&&c.privateChatId){
  return {platform,configSpace,appId:c.appId,senderId:c.ownerId,chatId:c.privateChatId,isPrivate:true,privateOnly:true};
 }
 return {platform,configSpace,appId:c.appId,senderId:c.ownerId,chatId:null,openId:c.ownerId,isPrivate:true,ownerDM:true};
}
/** A notice to the owner's private chat with the supervisor bot (nothing if no supervisor is connected). */
export function notifyOwner(text:string){
 const s=getSetting('supervisor');
 const c=s&&credential(s.spaceId,s.kind);
 if(c?.enabled)enqueue(ownerDestination(s.spaceId,s.kind,c),text,{kind:'notice'});
}
// Delivery starts right away (the runtime registers the sender); the outbox poll is only a fallback.
let outboxReady:(()=>void)|null=null;
export function onEnqueue(fn:()=>void){outboxReady=fn;}
// Every message Herald sends passes the outbound check. Routing markers never reach a chat, a "stay silent" answer is not
// sent, and nothing about Herald's own internals or any secret goes to anyone but the owner. A prompt rule alone did not
// keep the model, harness, containers, platform-access details or raw markers out of groups.
const MARKER=/^\s*(?:\[群内\]|【群内】|\[话题\]|【话题】)\s*/;
const SILENT=/(^|\n)[ \t]*(\[静默\]|【静默】|NO_REPLY)[ \t]*(\n|$)/;
// Deployment words the check also holds (profile.privacy): the server's own addresses, outside platforms' names (as
// in "my <platform> token") and credential names that are a leak on their own.
export const esc=(x:string)=>String(x).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
// How a reply names the agent itself ("我" or its configured name).
const SELF=`(?:我|${esc(AGENT)})`;
const PRIV=(profile as any).privacy||{};
const alt=(xs:string[])=>(xs||[]).map(esc).join('|');
const SERVER=alt(PRIV.serverAddresses);
const PLATFORMS=alt(PRIV.platformNames);
const TERMS=alt(PRIV.secretTerms);
// Names of this deployment's own executors or frameworks that the agent must not reveal (profile privacy.selfNames).
const SELF_NAMES=alt(PRIV.selfNames);
// Multi-word ones (e.g. a framework's full name) are a leak wherever they appear; short ones only when it says it is one.
const SELF_PHRASES=alt((PRIV.selfNames||[]).filter((n:string)=>/\s/.test(n)));
// A short one next to what it would name ("<harness> 蜂群 · 第 4 报", 12-11 in a company group): a leak too.
const SELF_AS_RUNTIME=SELF_NAMES?`(?<![A-Za-z])(?:${SELF_NAMES})(?![A-Za-z])\\s*(?:蜂群|集群|执行器|引擎|后端|底座|模型|子代理|分身|agent|harness|swarm)`:'';
// This server's own folders: the data root, the install folder around the app (e.g. /opt/<name> for /opt/<name>/app,
// else the app folder), the containers' fixed MCP mount and the /dev/shm scratch dirs. Only folders two or more levels
// deep (a top-level /app or /data is too common in ordinary text), and only as whole path segments: not inside a word
// or URL ("github.com/apple"), not followed by more letters ("/srv/heraldx").
const APP_DIR=resolve('.');
const depth=(p:string)=>p.split('/').filter(Boolean).length;
const INSTALL_DIR=depth(APP_DIR)>=3?dirname(APP_DIR):APP_DIR;
const PATHS=`(?<![\\w.])(?:${alt([root,INSTALL_DIR,'/opt/herald-mcp','/dev/shm/herald'].filter(p=>depth(p)>=2))})(?!\\w)`;
// The patterns stay as single literals: splitting them would make it harder to check that they still match the same text.
const LEAKS:[string,RegExp][]=[
 ['密钥或凭据',new RegExp(String.raw`sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{15,}|`+CLI_KEY_RE+String.raw`[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|Bearer\s+[A-Za-z0-9._~+\/-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|(?:app_?secret|password|passwd|secret_?key|access_?key)\s*[:=]\s*\S{6,}`,'i')],
 ['服务器内部路径或地址',new RegExp(`${PATHS}|claude-install|${SERVER?SERVER+'|':''}herald-tool|mcp__|claude-mcp|policy\\.mjs|CLAUDE\\.md`)],
 ['内部标记或规则',/【(?:旁听|来源|权限|补交|先回执|QQ 规则|同一聊天里还没结束的任务)】|此参数不允许由执行容器提供/],
 // Orchestration and bookkeeping a weaker model posted into groups (session review 12-17): a lead's orders to its
 // helpers, step-budget notes, quota and routing talk.
 ['内部编排或记账',/主控指令|给\s*\S{1,20}\s*的(?:数学)?提示[:：]|\[(?:省步数说明|静默以外[^\]]{0,12})\]|本轮(?:的)?(?:额度|预算|步数)(?:已)?用(?:尽|完)|任务消息额度|路由验证|回复目标写成|线程绑定写死/],
 // A task that posts its own deliberation about whether to answer ("按规则我可以简短确认，或者回 [静默]") is held.
 // Narrow on purpose: replayed over the sent history, it matches nothing else outside the owner's chats.
 ['自述的规则推理',/[\[【]静默[\]】]|按(?:规则|约定)[，,]?\s*我(?:应该|该|可以|要|只|就|得)|(?:没有|不是)在问我|我(?:应该|该)回(?:复|应)?/],
 // Off unless the deployment hides which models and frameworks run its agent (profile privacy.hideSelf).
 ...(PRIV.hideSelf?[['自身模型、框架或运行环境',new RegExp(`${SELF}\\s*(?:现在|目前|当前|这会儿|今天|本身|其实|已经)?\\s*(?:是|就是|用的?|使用|基于|跑在|运行在|底层|背后|换成了?|切到了?)[^。！？\\n]{0,24}(?:Claude|Opus|Sonnet|Haiku|Anthropic|Agent SDK|GPT-?\\d|gpt-\\d|Codex|DeepSeek|Gemini${SELF_NAMES?'|'+SELF_NAMES:''})${SELF_PHRASES?'|'+SELF_PHRASES:''}${SELF_AS_RUNTIME?'|'+SELF_AS_RUNTIME:''}|底层(?:用的|是|模型|框架)(?![^。！？\\n]{0,16}(?:不便|不方便|不能说|不好说|不说|保密|不透露|不公开))|(?:我的|我自己的|我这边的?|${esc(AGENT)} ?的)\\s*(?:harness|系统提示|提示词|执行容器|隔离容器|工作容器|执行环境|宿主机|工具清单|MCP|技术栈)|执行容器|隔离容器|工作容器|(?:我|我这路|我这边|我这里)[^。！？\\n]{0,16}(?:子代理|subagent|执行单元|分身)`,'i')] as [string,RegExp]]:[]),
 ['平台访问细节',new RegExp(`平台凭据|platform credential|${TERMS?TERMS+'|':''}宿主机给的${PLATFORMS?`|${SELF}[^。！？\\n]{0,20}(?:${PLATFORMS})[^。！？\\n]{0,20}(?:凭据|token|令牌|登录态|AccessKey|\\bAK\\b|额度|配额|预算|余额)`:''}`,'i')],
];
// Two tasks of one group answering the same thing (12-10: "撤不掉…" twice, 40 s apart, from the request and the nudge
// after it): a result nearly the same as another task's message to that group (same thread) in the last 10 minutes
// stays unsent.
const ECHO_WINDOW_MS=10*60e3;
const ECHO_SHARE=0.7;
function echoOfSibling(o:any,body:string,opts:any){
 if((opts.kind||'result')!=='result'||!o?.chatId||o.isPrivate||isOwnerDestination(o)||opts.attachments?.length)return false;
 const mine=bigrams(body);
 if(mine.size<MIN_COMPARED_BIGRAMS)return false;
 const since=new Date(Date.now()-ECHO_WINDOW_MS).toISOString();
 const rows=db.prepare("SELECT body FROM outbox WHERE json_extract(origin,'$.chatId')=? AND coalesce(json_extract(origin,'$.threadId'),'')=? AND (task_id IS NULL OR task_id!=?) AND status IN ('sent','pending','unknown') AND created>=? LIMIT 40").all(o.chatId,o.threadId||'',opts.taskId??'',since) as any[];
 return rows.some(r=>sharedShare(mine,bigrams(r.body))>=ECHO_SHARE);
}
export function isOwnerDestination(o:any){
 return !!(o?.privateOnly||o?.ownerDM||(o?.isPrivate&&o.senderId&&o.senderId===credential(o.configSpace,o.platform)?.ownerId));
}
// One company's name never reaches another company's chat (owner's global-entry groups see every company). The names are
// the deployment's (profile.companyMarkers); the public dashboard address (profile.publicUrl) is not a mention.
const MARKERS=Object.entries((profile as any).companyMarkers||{})
 .filter(([k,v])=>!k.startsWith('_')&&Array.isArray(v)) as [string,string[]][];
// A name the asker used in the request itself may be echoed back (a QQ group asking for one company's member list).
const HOST=String(profile.publicUrl||'').replace(/^https?:\/\//,'').replace(/\/.*$/,'');
const PUBLIC_URL=HOST?new RegExp(`https?:\\/\\/${esc(HOST)}\\S*`,'gi'):null;
const MAX_NAMED_COMPANIES=3;
function otherCompany(origin:any,body:string,asked=''){
 if(origin?.globalGroup||!origin?.configSpace)return [];
 const text=PUBLIC_URL?body.replace(PUBLIC_URL,''):body;
 return MARKERS
  .filter(([space])=>space!==origin.configSpace)
  .flatMap(([,words])=>words.filter(w=>text.includes(w)&&!asked.includes(w)))
  .slice(0,MAX_NAMED_COMPANIES);
}
export function outboundProblems(origin:any,body:string,asked=''){
 if(isOwnerDestination(origin))return [];
 const other=otherCompany(origin,body,asked);
 const leaks=LEAKS.filter(([,rx])=>rx.test(body)).map(([k])=>k);
 return [...leaks,...other.length?[`其他公司的名称（${other.join('、')}）`]:[]];
}
export const stripMarker=(body:string)=>body.replace(MARKER,'');

const ASKED_MAX=4000;
const HELD_QUOTE_MAX=3000;
const INSERT_OUTBOX='INSERT INTO outbox(id,task_id,origin,body,created,kind,ref,attachments,status,error,rich,not_before) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
// A held message goes to the owner instead (via the supervisor bot when there is one), with the original text to forward.
function sendHeldToOwner(o:any,body:string,error:string,problems:string[],taskId:string|null){
 event('error',`${error}（${String(o.chatId||'').slice(-6)}）`,null,taskId);
 const s=getSetting('supervisor'),sc=s&&credential(s.spaceId,s.kind),fc=credential(o.configSpace,o.platform);
 const dest=sc?.enabled?ownerDestination(s.spaceId,s.kind,sc):fc?ownerDestination(o.configSpace,o.platform,fc):null;
 const chat:any=o.chatId&&db.prepare('SELECT name FROM chats WHERE chat_id=?').get(o.chatId);
 if(!dest)return;
 const notice=`有一条要发到「${chat?.name||o.chatId||'对方'}」的消息被外发检查拦下（${problems.join('、')}），没有发出。原文如下，确认无碍的话你可以自己转发：\n\n${body.slice(0,HELD_QUOTE_MAX)}`;
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,kind) VALUES(?,?,?,?,?,?)')
  .run(randomUUID(),taskId,JSON.stringify(dest),notice,now(),'message');
}
// Every text a structured message shows, for the outbound check (it may say more than the plain body).
function richText(r:RichMessage){
 const fields=(r.fields||[]).map(f=>`${f.label} ${f.value}`);
 const links=(r.links||[]).map(l=>`${l.label} ${l.url}`);
 return [r.title,...r.lines||[],...fields,...r.more?.lines||[],...links,r.note||''].join('\n');
}
// hold: problems the caller found itself (unbackedClaims), held like the outbound check's own.
// rich: the same message in structured form, for channels that render it (core/channel.ts RichMessage); body stays the full text.
type EnqueueOpts={taskId?:string|null,kind?:string,ref?:string|null,replyTo?:string|null,attachments?:{path:string,name:string}[],hold?:string[],rich?:RichMessage,notBefore?:string|null};
// Feishu (and others) take everything up to the next space into an auto-link, so 「https://x/y：说明」 linked the words
// too. A URL followed directly by a non-ASCII character gets a space; code blocks stay.
const URL_THEN_TEXT=/(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+)(?=[^\x00-\x7f])/g;
// Paths inside a task's container (the knowledge library, workspace, session folder, the app's code) mean nothing to people
// in a chat and show how Herald is built (12-11, a company group: "已按这个口径存成公司做法页：`/library/<space>/decisions/…md`",
// and the owner: "全都展示出来了"). Outside his own chats they become plain words. CLI users keep them: they fetch their
// files by those paths.
const CONTAINER_PATH=/`?(?<![\w.~-])\/(library|workspace|session|herald)(?![\w-])(?:\/[^\s`'"<>）)】，。；：:!！?？]*)?`?/g;
const PATH_WORDS:Record<string,string>={library:'知识库',workspace:'工作区',session:'工作区',herald:'系统内部'};
export function plainPaths(text:string){
 return text.replace(CONTAINER_PATH,(_m,root:string)=>`（${PATH_WORDS[root]}）`);
}
export function spaceAfterUrls(text:string){
 return String(text).split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part,i)=>i%2?part:part.replace(URL_THEN_TEXT,'$1 ')).join('');
}
export function enqueue(origin:any,body:string,opts:EnqueueOpts={}){
 const id=randomUUID();
 const task:any=opts.taskId&&db.prepare("SELECT space_id,prompt,json_extract(origin,'$.test') testing FROM tasks WHERE id=?").get(opts.taskId);
 // A notification can target the supervisor even when its source is a CLI test. Keep it in that request's terminal.
 if(task?.testing||origin?.test){
  if(opts.taskId)event('cli_message',body,task?.space_id||null,opts.taskId);
  return id;
 }
 if(!origin)return null;
 const o={...origin};
 if(opts.replyTo!==undefined)o.messageId=opts.replyTo;
 body=spaceAfterUrls(stripMarker(body));
 // Anyone but the owner: the extensions' outbound rewrites first (e.g. aliases for names that must not go out).
 let rich=opts.rich&&JSON.parse(spaceAfterUrls(JSON.stringify(opts.rich)));
 if(!isOwnerDestination(o)){
  body=outboundRewrite(body,o);
  if(rich)rich=JSON.parse(outboundRewrite(JSON.stringify(rich),o));
  if(!o.cli){body=plainPaths(body);if(rich)rich=JSON.parse(plainPaths(JSON.stringify(rich)));}
 }
 const echo=echoOfSibling(o,body,opts);
 const raw=rawData(o,body,opts);
 const silent=(SILENT.test(body)&&!opts.attachments?.length)||echo||raw;
 const asked=String(task?.prompt||'').slice(0,ASKED_MAX);
 const checked=rich?body+'\n'+richText(rich):body;
 const problems=silent?[]:[...outboundProblems(o,checked,asked),...opts.hold||[]];
 const status=silent?'silent':problems.length?'held':'pending';
 const error=raw?'答复只是一段原始数据（接口返回的 JSON），未发到群里':echo?'另一个任务刚在这个群里发过几乎一样的内容，未重复发送':silent?'回复里带了静默标记，未发送':problems.length?'外发检查拦下：'+problems.join('、'):'';
 const attachments=opts.attachments?.length?JSON.stringify(opts.attachments):null;
 db.prepare(INSERT_OUTBOX).run(id,opts.taskId??null,JSON.stringify(o),body,now(),opts.kind||'result',opts.ref??null,attachments,status,error,rich?JSON.stringify(rich):null,opts.notBefore??null);
 if(problems.length)sendHeldToOwner(o,body,error,problems,opts.taskId??null);
 if(outboxReady)setImmediate(outboxReady);
 return id;
}

// A final answer that is nothing but machine data (an API's JSON reply, 12-17 in a group: {"ack": true, …} posted as
// the answer after a POST) is not something to say to people: kept unsent in groups, unless the request asked for it.
const ASKS_FOR_DATA=/json|yaml|配置|原样|原文|格式|schema|返回值|输出/i;
function rawData(o:any,body:string,opts:any){
 // Inside a topic thread it may be the asked-for answer (a question about a format): only the main group is spared.
 if((opts.kind||'result')!=='result'||!o?.chatId||o.threadId||isOwnerDestination(o)||opts.attachments?.length)return false;
 const t=body.trim();
 if(!/^[\[{][\s\S]*[\]}]$/.test(t))return false;
 const asked:any=opts.taskId?db.prepare('SELECT prompt FROM tasks WHERE id=?').get(opts.taskId):null;
 if(ASKS_FOR_DATA.test(String(asked?.prompt||'')))return false;
 try{JSON.parse(t);return true;}catch{return false;}
}

// A task's final answer is posted as its result; when the task already said it with send_message in the same chat, a
// second copy is noise (the same answer twice, or "已经作为附件发到群里…" after the attachment itself). Returns why the
// result should stay unsent, or null.
