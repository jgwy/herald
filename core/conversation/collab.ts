// Group-chat collaboration: what Herald hears in chats and what it says back.
// - Inbound: registerChat / record (store a chat message and decide whether it is addressed to Herald, for the owner,
//   or overheard), chatContext (recent history for the model), sessionBase / sessionKeyFor (which session a chat maps to).
// - Outbound: enqueue (every message Herald sends; runs the outbound leak check), outboundProblems, stripMarker,
//   alreadySent (suppress a final answer that repeats what send_message already said), ownerDestination.
// - Owner side: ownerCommand (/状态, /成员办事, /新会话, /批准 …), decide (approve or reject a task), trivialKind
//   (greetings and acks that get a reaction instead of a run), tokenStats / usageReport, inbox, collabState.
import {randomUUID} from 'node:crypto';
import {channelOf, type RichMessage} from '../channel.ts';
import {db, credential, getSetting, setSetting, event, hash, now, collabSettings, rotateSession, sessionGeneration, root} from '../store.ts';
import {dirname, resolve} from 'node:path';
import {allHarnesses, harnessDown, harnessOf, harnessOrder, limitedUntil, mainHarness} from '../harness.ts';
import {statusLines, outboundRewrite} from '../extensions.ts';
import {AGENT, OWNER, profile, localTime, CLI_KEY_RE} from '../profile.mjs';
const OWNER_NAMES=new Set([OWNER,profile.owner?.nickname,...(profile.owner?.aliases||[])].filter(Boolean).map((x:string)=>x.toLowerCase()));
const escapeRe=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
import {isSupervisor, setMemberWork} from '../access/index.ts';

// Feishu content → readable text. Mentions become @名字 so the model sees who was addressed.

const DAY_MS=86400e3;
const HOUR_MS=36e5;

// ---- Chats and inbound messages ----

const CHAT_PATCH_FIELDS=['name','kind','member','cursor','polled','poll_error','last_message'];
export function registerChat(appId:string,space:string,chatId:string,patch:any={}){
 db.prepare("INSERT INTO chats(app_id,chat_id,space_id,name,kind,member) VALUES(?,?,?,?,?,?) ON CONFLICT(app_id,chat_id) DO NOTHING")
  .run(appId,chatId,space,patch.name||'',patch.kind||'group',patch.member?1:0);
 const sets:string[]=[],vals:any[]=[];
 for(const k of CHAT_PATCH_FIELDS){
  if(patch[k]===undefined)continue;
  sets.push(k+'=?');
  vals.push(k==='member'?(patch[k]?1:0):patch[k]);
 }
 if(sets.length)db.prepare(`UPDATE chats SET ${sets.join(',')} WHERE app_id=? AND chat_id=?`).run(...vals,appId,chatId);
}
export type Inbound={
 messageId:string,chatId:string,senderId:string,senderName:string,senderType:string,text:string,mentions:string[],
 replyTo?:string|null,threadId?:string|null,created:string,isPrivate:boolean,source:'event'|'poll',backfill?:boolean,system?:boolean,
};

const MAX_STORED_TEXT=20000;
const INSERT_MESSAGE='INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,'
 +'reply_to,thread_id,created,source,addressed,for_owner,implicit) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
const UPSERT_AGENT="INSERT INTO agents VALUES(?,?,?,?,?,1) ON CONFLICT(app_id,open_id) DO UPDATE SET "
 +"name=excluded.name,kind=excluded.kind,seen=excluded.seen,messages=messages+1";

// A message is "for Herald" when it @s the bot, replies to something Herald sent, or arrives in a private chat.
export function record(space:string,appId:string,m:Inbound,botOpenId:string,ownerId:string){
 const id=hash(`feishu:${appId}:${m.messageId}`);
 const existing:any=db.prepare('SELECT * FROM chat_messages WHERE id=?').get(id);
 if(existing){
  if(!existing.sender_name&&m.senderName)db.prepare('UPDATE chat_messages SET sender_name=? WHERE id=?').run(m.senderName,id);
  return {row:existing,fresh:false};
 }
 const repliedTo:any=m.replyTo?db.prepare('SELECT * FROM outbox WHERE platform_message_id=?').get(m.replyTo):null;
 // A topic thread Herald has answered in is a conversation with Herald: follow-ups there need no @.
 const inOurThread=!!m.threadId
  &&!!db.prepare('SELECT 1 FROM chat_messages WHERE thread_id=? AND sender_id=? LIMIT 1').get(m.threadId,botOpenId);
 // A thread follow-up that @s someone else (another bot or person) is for them, not for Herald. Other agents chatting in
 // the topic without an @ are overheard: Herald reads them and stays silent unless it has something to add.
 const toOthers=m.mentions.some(x=>x!==botOpenId)&&!m.mentions.includes(botOpenId);
 // Feishu system notices (joins, renames) are never addressed to Herald.
 const aliases:string[]=(collabSettings().aliases||[]).filter(Boolean).map(String);
 // The owner naming himself says nothing to Herald; the owner naming Herald does, even without an @.
 const fromOwner=!!ownerId&&m.senderId===ownerId;
 const callNames=fromOwner?aliases.filter(a=>!OWNER_NAMES.has(a.toLowerCase())):aliases;
 const plain=m.text.replace(/@\S+/g,'').trim();
 const names=callNames.length?new RegExp(callNames.map(escapeRe).join('|'),'i'):null;
 // Called by name at the start ("Herald，…", "Herald 帮我…"): as good as an @ when the owner does it.
 const calledByName=fromOwner&&!!names&&new RegExp(`^(?:${callNames.map(escapeRe).join('|')})(?:[\\s,，:：!！、]|$)`,'i').test(plain);
 const addressed=!m.system&&m.senderId!==botOpenId
  &&(m.isPrivate||m.mentions.includes(botOpenId)||!!repliedTo||(inOurThread&&!toOthers&&m.senderType!=='app')||calledByName);
 const forOwner=m.senderId!==ownerId&&m.mentions.includes(ownerId);
 // Implicit: not addressed, but the message names Herald or the owner (or @s the owner). Herald listens in and decides whether to speak.
 const implicit=!m.system&&!addressed&&!m.isPrivate&&m.senderId!==botOpenId
  &&((!fromOwner&&(forOwner||(inOurThread&&!toOthers)))||(!!names&&names.test(plain)));
 db.prepare(INSERT_MESSAGE).run(
  id,space,appId,m.chatId,m.messageId,m.senderId,m.senderName,m.senderType,m.text.slice(0,MAX_STORED_TEXT),JSON.stringify(m.mentions),
  m.replyTo||null,m.threadId||null,m.created,m.source,addressed?1:0,forOwner?1:0,implicit?1:0,
 );
 registerChat(appId,space,m.chatId,{kind:m.isPrivate?'p2p':undefined,last_message:m.created});
 if(m.senderId&&m.senderName&&m.senderId!==botOpenId){
  db.prepare(UPSERT_AGENT).run(appId,m.senderId,m.senderName,m.senderType==='app'?'agent':'person',m.created);
 }
 return {row:db.prepare('SELECT * FROM chat_messages WHERE id=?').get(id) as any,fresh:true,repliedTo};
}

// ---- Context and sessions ----

const CONTEXT_LINE_MAX=700;
const CONTEXT_RECENT_MAX=14000;
const CONTEXT_THREAD_MAX=6000;
const RECENT_SQL='SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND created<=? AND created>? ORDER BY created DESC LIMIT ?';
const THREAD_SQL='SELECT * FROM (SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND thread_id=? ORDER BY created DESC LIMIT 29) '
 +'UNION SELECT * FROM (SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND thread_id=? ORDER BY created LIMIT 1) ORDER BY created';

// One message as the model sees it: time, (topic,) sender name and open_id, text.
function contextLine(r:any,tag=false){
 const topic=tag&&r.thread_id?`〔话题 ${r.thread_id.slice(-6)}〕`:'';
 const agent=r.sender_type==='app'?'〔agent〕':'';
 const text=r.text.replace(/\s+\n/g,'\n').slice(0,CONTEXT_LINE_MAX);
 return `[${local(r.created)}]${topic} ${r.sender_name||r.sender_id}${agent}(${r.sender_id}): ${text}`;
}

// Recent conversation for the model: who said what, with open_ids so it can @ people correctly.
// sinceIso: a continuing session already holds everything up to its previous turn, so only newer messages are added.
export function chatContext(appId:string,chatId:string,beforeIso:string,threadId?:string|null,sinceIso?:string|null){
 const limit=collabSettings().contextMessages;
 const rows=(db.prepare(RECENT_SQL).all(appId,chatId,beforeIso,sinceIso||'',limit) as any[]).reverse();
 // The topic's first message plus its latest replies (a long topic used to show only its first 30).
 const thread=threadId?(db.prepare(THREAD_SQL).all(appId,chatId,threadId,appId,chatId,threadId) as any[]):[];
 // In the whole-chat view, replies from different topics interleave; the tag says which topic each belongs to.
 let text=rows.map(r=>contextLine(r,true)).join('\n');
 if(text.length>CONTEXT_RECENT_MAX)text='…\n'+text.slice(-CONTEXT_RECENT_MAX);
 const chat:any=db.prepare('SELECT name,kind FROM chats WHERE app_id=? AND chat_id=?').get(appId,chatId);
 return {
  chatName:chat?.name||'',
  chatKind:chat?.kind||'group',
  recent:text,
  thread:thread.length?thread.map(r=>contextLine(r)).join('\n').slice(-CONTEXT_THREAD_MAX):'',
 };
}
// One session per chat (per topic thread when there is one); after a quiet gap a new message starts a fresh episode.
export function sessionBase(space:string,origin:any){
 if(!origin?.chatId)return '';
 const thread=origin.threadId?[origin.threadId]:[];
 const parts=[space,origin.platform,origin.appId,origin.chatId,!!origin.isPrivate,!!origin.globalGroup,...thread];
 return hash(JSON.stringify(parts)).slice(0,24);
}
const THREAD_SESSION_SQL="SELECT t.session_key k FROM chat_messages m JOIN outbox o ON o.platform_message_id=m.message_id "
 +"JOIN tasks t ON t.id=o.task_id WHERE m.thread_id=? AND t.space_id=? AND t.session_key IS NOT NULL ORDER BY m.created LIMIT 1";
export const sessionKeyFor=(space:string,origin:any,fallback:string)=>{
 // A follow-up inside a topic thread that Herald opened continues the conversation that answered there.
 if(origin?.threadId){
  const r:any=db.prepare(THREAD_SESSION_SQL).get(origin.threadId,space);
  if(r?.k)return r.k;
 }
 const base=sessionBase(space,origin);
 if(!base)return fallback;
 const key=()=>{
  const g=sessionGeneration(base);
  return g?`${base}-g${g}`:base;
 };
 const last:any=db.prepare("SELECT status,updated FROM tasks WHERE session_key=? ORDER BY updated DESC LIMIT 1").get(key());
 const settled=last&&!['queued','scheduled','running'].includes(last.status);
 if(settled&&Date.now()-new Date(last.updated).getTime()>collabSettings().episodeMinutes*60000)rotateSession(base);
 return key();
};
export const local=(iso:string)=>localTime(iso);

// ---- Outbound ----

export function ownerDestination(configSpace:string,platform:string,c:any){
 if(isSupervisor(configSpace,platform,c.appId)&&c.privateChatId){
  return {platform,configSpace,appId:c.appId,senderId:c.ownerId,chatId:c.privateChatId,isPrivate:true,privateOnly:true};
 }
 return {platform,configSpace,appId:c.appId,senderId:c.ownerId,chatId:null,openId:c.ownerId,isPrivate:true,ownerDM:true};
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
const esc=(x:string)=>String(x).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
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
 // A task that posts its own deliberation about whether to answer ("按规则我可以简短确认，或者回 [静默]") is held.
 // Narrow on purpose: replayed over the sent history, it matches nothing else outside the owner's chats.
 ['自述的规则推理',/[\[【]静默[\]】]|按(?:规则|约定)[，,]?\s*我(?:应该|该|可以|要|只|就|得)|(?:没有|不是)在问我|我(?:应该|该)回(?:复|应)?/],
 // Off unless the deployment hides which models and frameworks run its agent (profile privacy.hideSelf).
 ...(PRIV.hideSelf?[['自身模型、框架或运行环境',new RegExp(`${SELF}\\s*(?:现在|目前|当前|这会儿|今天|本身|其实|已经)?\\s*(?:是|就是|用的?|使用|基于|跑在|运行在|底层|背后|换成了?|切到了?)[^。！？\\n]{0,24}(?:Claude|Opus|Sonnet|Haiku|Anthropic|Agent SDK|GPT-?\\d|gpt-\\d|Codex|DeepSeek|Gemini${SELF_NAMES?'|'+SELF_NAMES:''})${SELF_PHRASES?'|'+SELF_PHRASES:''}|底层(?:用的|是|模型|框架)(?![^。！？\\n]{0,16}(?:不便|不方便|不能说|不好说|不说|保密|不透露|不公开))|(?:我的|我自己的|我这边的?|${esc(AGENT)} ?的)\\s*(?:harness|系统提示|提示词|执行容器|隔离容器|工作容器|执行环境|宿主机|工具清单|MCP|技术栈)|执行容器|隔离容器|工作容器`,'i')] as [string,RegExp]]:[]),
 ['平台访问细节',new RegExp(`平台凭据|platform credential|${TERMS?TERMS+'|':''}宿主机给的${PLATFORMS?`|${SELF}[^。！？\\n]{0,20}(?:${PLATFORMS})[^。！？\\n]{0,20}(?:凭据|token|令牌|登录态|AccessKey|\\bAK\\b|额度|配额|预算|余额)`:''}`,'i')],
];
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
 if(!isOwnerDestination(o)){body=outboundRewrite(body,o);if(rich)rich=JSON.parse(outboundRewrite(JSON.stringify(rich),o));}
 const silent=SILENT.test(body)&&!opts.attachments?.length;
 const asked=String(task?.prompt||'').slice(0,ASKED_MAX);
 const checked=rich?body+'\n'+richText(rich):body;
 const problems=silent?[]:[...outboundProblems(o,checked,asked),...opts.hold||[]];
 const status=silent?'silent':problems.length?'held':'pending';
 const error=silent?'回复里带了静默标记，未发送':problems.length?'外发检查拦下：'+problems.join('、'):'';
 const attachments=opts.attachments?.length?JSON.stringify(opts.attachments):null;
 db.prepare(INSERT_OUTBOX).run(id,opts.taskId??null,JSON.stringify(o),body,now(),opts.kind||'result',opts.ref??null,attachments,status,error,rich?JSON.stringify(rich):null,opts.notBefore??null);
 if(problems.length)sendHeldToOwner(o,body,error,problems,opts.taskId??null);
 if(outboxReady)setImmediate(outboxReady);
 return id;
}

// A task's final answer is posted as its result; when the task already said it with send_message in the same chat, a
// second copy is noise (the same answer twice, or "已经作为附件发到群里…" after the attachment itself). Returns why the
// result should stay unsent, or null.
const bigrams=(s:string)=>{
 const t=s.replace(/<at[^>]*>[^<]*<\/at>/g,'').replace(/[\s\p{P}\p{S}]/gu,'').toLowerCase(),out=new Set<string>();
 for(let i=0;i<t.length-1;i++)out.add(t.slice(i,i+2));
 return out;
};
const TOLD=/^[^\n]{0,60}?(?:已经?|都)[^。！\n]{0,40}?(?:发到|发在|发给|发进|私发|私信|贴到|贴在|作为附件|放在附件|见附件|见上)/;
const MIN_COMPARED_BIGRAMS=10;
const REPEAT_SHARE=0.6;
const SUBSTANTIAL_BODY=150;
// Share of a's bigrams that also occur in b.
function sharedShare(a:Set<string>,b:Set<string>){
 let n=0;
 for(const x of a)if(b.has(x))n++;
 return n/a.size;
}
const SENT_MESSAGES_SQL="SELECT body,attachments,origin FROM outbox WHERE task_id=? AND kind='message' "
 +"AND status IN ('sent','pending','unknown')";
export function alreadySent(taskId:string,origin:any,text:string):string|null{
 const where=(o:any)=>o?.chatId||o?.openId||o?.senderId||'';
 const here=where(origin);
 if(!here)return null;
 const rows=db.prepare(SENT_MESSAGES_SQL).all(taskId) as any[];
 const sent=rows.filter(r=>{try{return where(JSON.parse(r.origin))===here;}catch{return false;}});
 if(!sent.length)return null;
 const a=bigrams(text);
 // Most of the answer already in one earlier message = said twice (a summary after progress updates stays below 0.6).
 if(a.size>=MIN_COMPARED_BIGRAMS){
  for(const r of sent)if(sharedShare(a,bigrams(r.body))>=REPEAT_SHARE)return '和本任务已发的消息重复';
 }
 const delivered=sent.some(r=>r.attachments||/https?:\/\//.test(r.body)||r.body.length>=SUBSTANTIAL_BODY);
 return delivered&&TOLD.test(text)?'只是在说已经发过的内容':null;
}

// A final answer that says something was done in chat (已发到群里 / 已私信 / 已登记给…批准 / 已经告诉…) when nothing of
// the kind was sent is held for the owner like a leak. Kept loose on purpose: anything sent from this chat or session in
// the last day counts (answers lean on earlier turns and on sibling tasks), and a claim about an issue, MR or document is
// not checked (those writes happen outside the outbox).
const CLAIM_WINDOW_MS=DAY_MS;
const CLAIMS:[string,RegExp][]=[
 ['已发到群里',/已(?:经)?(?:都)?(?:发|贴|转发?|放)(?:到|在|进)了?(?:这个|本|那个)?群|已在群里(?:发|回|答复|更正|说)/],
 ['已私信',/已(?:经)?(?:私信|私聊|私发)|已(?:经)?(?:单独)?(?:发|转)给?(?:你|他|她)?的?私聊/],
 ['已提交批准',/已(?:经)?(?:登记|提交)给?[^。！？\n]{0,10}(?:批准|审批)|已登记(?:给|了)|已(?:经)?提交了?(?:申请|请求)/],
 ['已经告诉',/已(?:经)?(?:告诉|转告|告知|知会)/],
];
const ELSEWHERE=/issue|\bMR\b|\bPR\b|merge|评论|comment|邮件|文档|卡片?|git(?:lab|hub)/i;
const CLAIM_TASKS_SQL="SELECT id FROM tasks WHERE id=? OR (session_key IS NOT NULL AND session_key=?) "
 +"OR (json_extract(origin,'$.chatId')=? AND updated>?)";
const CLAIM_SENT_SQL="SELECT origin,kind FROM outbox WHERE task_id=? AND kind!='notice' AND status IN ('sent','pending','sending','unknown')";
const CLAIM_REQUEST_SQL="SELECT 1 FROM events WHERE task_id=? AND message='新请求等待本人批准' "
 +"UNION SELECT 1 FROM op_approvals WHERE task_id=? UNION SELECT 1 FROM outbox WHERE task_id=? AND kind IN ('question','approval') LIMIT 1";
// The sentences of the text that make each claim, skipping those about writes outside chat.
function claimsIn(text:string){
 const sentences=text.replace(/<at[^>]*>[^<]*<\/at>/g,'').split(/[。！？!?\n]+/);
 const out=new Set<string>();
 for(const sentence of sentences){
  if(ELSEWHERE.test(sentence))continue;
  for(const [label,rx] of CLAIMS)if(rx.test(sentence))out.add(label);
 }
 return out;
}
// What this task, its session and its chat actually did in the window: sends to groups, to private chats, requests.
function claimEvidence(task:any){
 const origin=JSON.parse(task.origin||'{}');
 const since=new Date(Date.now()-CLAIM_WINDOW_MS).toISOString();
 const ids=(db.prepare(CLAIM_TASKS_SQL).all(task.id,task.session_key||null,origin.chatId||null,since) as any[]).map(r=>r.id);
 const seen={group:false,private:false,any:false,request:false};
 for(const id of ids){
  for(const r of db.prepare(CLAIM_SENT_SQL).all(id) as any[]){
   const o=JSON.parse(r.origin||'{}');
   seen.any=true;
   if(o.chatId&&!o.isPrivate)seen.group=true;
   if(o.isPrivate||o.ownerDM||o.privateOnly)seen.private=true;
  }
  if(db.prepare(CLAIM_REQUEST_SQL).get(id,id,id))seen.request=true;
 }
 return seen;
}
export function unbackedClaims(task:any,text:string):string[]{
 const claims=claimsIn(text);
 if(!claims.size)return [];
 const seen=claimEvidence(task);
 const backed:Record<string,boolean>={'已发到群里':seen.group,'已私信':seen.private,'已提交批准':seen.request,'已经告诉':seen.any||seen.request};
 return [...claims].filter(c=>!backed[c]).map(c=>`说「${c}」但没有对应的发送或登记记录`);
}

// ---- Usage ----

// All tokens of one run: new input, cache writes, cache reads and output.
const runTokens=(t:any)=>(t.input_tokens||0)+(t.cache_creation_input_tokens||0)+(t.cache_read_input_tokens||0)+(t.output_tokens||0);
const cents=(usd:number)=>Math.round(usd*100)/100;
// Claude Code reports per-run usage; the subscription's remaining quota itself is only visible on claude.ai.
export function tokenStats(sinceIso:string){
 let runs=0,input=0,cacheWrite=0,cacheRead=0,output=0,usd=0,maxContext=0;
 for(const r of db.prepare("SELECT usage FROM tasks WHERE usage IS NOT NULL AND updated>=?").all(sinceIso) as any[]){
  try{
   const u=JSON.parse(r.usage),t=u.total||{};
   runs++;
   input+=t.input_tokens||0;
   cacheWrite+=t.cache_creation_input_tokens||0;
   cacheRead+=t.cache_read_input_tokens||0;
   output+=t.output_tokens||0;
   usd+=Number(u.costUsd)||0;
   maxContext=Math.max(maxContext,u.contextTokens||0);
  }catch{}
 }
 return {runs,input,cacheWrite,cacheRead,output,total:input+cacheWrite+cacheRead+output,apiEquivalentUsd:cents(usd),maxContext};
}
const USAGE_NOTES=[
 'tokens 含缓存读取；cacheRead 按 API 价约为新输入的 1/10',
 'apiEquivalentUsd 是按 API 价折算的参考值；Claude Code 走订阅，不按 token 计费',
 '订阅剩余额度无法在服务器读取，需在 claude.ai 设置 → 用量查看',
];
// Detailed usage for the usage tool: totals, per day (local time) and per space/mode.
export function usageReport(days:number){
 const since=new Date(Date.now()-days*DAY_MS).toISOString();
 const total=tokenStats(since);
 const byDay:any={},bySpace:any={};
 const rows=db.prepare("SELECT space_id,mode,executor,origin,usage,updated FROM tasks WHERE usage IS NOT NULL AND updated>=?").all(since) as any[];
 for(const r of rows){
  try{
   const u=JSON.parse(r.usage),t=u.total||{};
   const n=runTokens(t);
   const day=localTime(r.updated,10);
   const kind=JSON.parse(r.origin||'{}').implicit?'旁听':r.mode;
   for(const [map,key] of [[byDay,day],[bySpace,`${r.space_id}/${kind}`]] as any){
    const b=map[key]??={runs:0,tokens:0,output:0,cacheRead:0,usd:0};
    b.runs++;
    b.tokens+=n;
    b.output+=t.output_tokens||0;
    b.cacheRead+=t.cache_read_input_tokens||0;
    b.usd=cents(b.usd+(Number(u.costUsd)||0));
   }
  }catch{}
 }
 return {days,since,total,byDay,bySpace,notes:USAGE_NOTES};
}

// ---- Trivial messages ----

// Greetings, thanks, praise and plain acknowledgements get a reaction, not a model run. trivialKind says which:
// 'ack' (收到/好的/ok: Feishu reacts Get) or 'social' (greetings, thanks, praise: 红心眼), null when it needs a reply.
const ACK='ok|okay|好的?|好嘞|好滴|行|可以|收到|了解|明白|知道了|嗯+|哦+|噢+|\\+1|get|gotit|roger|没问题';
const SOCIAL=`你好|您好|hi|hello|hey|嗨|哈喽|在吗|在不在|在么|早|早上好|早安|午安|晚上好|晚安|谢谢|谢啦|多谢|感谢|辛苦了?|thanks|thankyou|thx|ty|哈+|赞|好赞|牛|牛逼|nb|厉害|666|太?棒了?|真棒|好棒|优秀|太强了?|绝了|爱了|nice|great|awesome|cool|啊|呀|啦|了|你|${esc(AGENT.toLowerCase())}`;
const ACK_RX=new RegExp(`^(?:${ACK})+$`);
const SOCIAL_RX=new RegExp(`^(?:${SOCIAL}|${ACK})+$`);
// The last six SOCIAL entries (啊 呀 啦 了 你 and the agent's name) are fillers: a message of fillers alone is not social.
const SOCIAL_WORD=new RegExp(SOCIAL.split('|').slice(0,-6).join('|'));
// Another agent's acknowledgement or status line (「收到。我独立复核…约15分钟回结论。」): it starts with an ack word,
// asks nothing and brings no material (results, links, code, errors). Such lines from a bot @-ing Herald started costly
// tasks that ended [静默]; they get the ack reaction instead. Anything with a question or something to look at still runs.
const AGENT_ACK_START=/^(?:收到|好的|明白|了解|知悉|已收到|ok|okay|roger|got it)[。！!，,：:\s]/i;
const AGENT_ASKS=/[？?]|吗|呢|是否|能否|可否|请|麻烦|帮(?:我|忙)|需要你|你来|你看|你现在|咱们|来[，,]/;
const AGENT_MATERIAL=/https?:\/\/|```|`[^`]+`|\d+\/\d+|报错|失败|根因|原因是|结论[：:]|结果[：:]|发现|附件|更正|我定|决定|[一二三][、.]|①/;
const AGENT_ACK_MAX=500;
function agentStatusLine(text:string){
 const t=text.replace(/<at[^>]*>[^<]*<\/at>/g,'').replace(/^(?:\s*@\S+)+/,'').trim();
 if(!t||t.length>AGENT_ACK_MAX)return false;
 return AGENT_ACK_START.test(t)&&!AGENT_ASKS.test(t)&&!AGENT_MATERIAL.test(t);
}
export function trivialKind(text:string,fromAgent=false):'ack'|'social'|null{
 if(fromAgent&&agentStatusLine(text))return 'ack';
 const names=collabSettings().aliases.map((a:string)=>a.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
 const t=text
  .replace(/@\S+/g,'')
  .replace(names?new RegExp(names,'gi'):/$^/,'')
  .replace(/[\s，。！!？?~～、,.\u{1F300}-\u{1FAFF}☀-➿]/gu,'')
  .toLowerCase();
 if(!t.length)return 'social';
 if(ACK_RX.test(t))return 'ack';
 return SOCIAL_RX.test(t)&&SOCIAL_WORD.test(t)?'social':null;
}
export const trivial=(text:string)=>!!trivialKind(text);
export function markHandled(rowId:string,how:string){db.prepare('UPDATE chat_messages SET handled=? WHERE id=?').run(how,rowId);}

// ---- Owner commands and approvals ----

// One harness in the /状态 line: its label, whether it is the main one, and why it is unavailable.
function harnessLabel(id:string,main:string){
 const h=harnessOf(id)!,r=h.ready(),d=harnessDown(id),l=limitedUntil(id);
 const state=!r.ok?`（${r.reason||'未配置'}）`:d?'（key 被拒，已停用）':l?`（额度用完，${localTime(l).slice(11,16)} 恢复）`:'';
 return `${h.label}${id===main?'（主）':''}${state}`;
}
function statusReport(){
 const counts=Object.fromEntries((db.prepare("SELECT status,COUNT(*) n FROM tasks GROUP BY status").all() as any[]).map(r=>[r.status,r.n]));
 const today:any=db.prepare("SELECT COUNT(*) n FROM tasks WHERE created>=?").get(new Date(Date.now()-DAY_MS).toISOString());
 const pending:any=db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE addressed=1 AND task_id IS NULL AND handled IS NULL AND created>=?")
  .get(new Date(Date.now()-DAY_MS).toISOString());
 // Harnesses in the owner's order (the main one first), then what each reports about itself (usage, quota).
 const main=mainHarness();
 const harnessLine=harnessOrder().map(id=>harnessLabel(id,main)).join(' → ');
 const harnessExtras=allHarnesses().flatMap(h=>h.statusLines?.()||[]).map(l=>'\n- '+l).join('');
 const extensionExtras=statusLines().map(l=>'\n- '+l).join('');
 const dashboard=String(getSetting('publicUrl',profile.publicUrl)).replace(/\/+$/,'');
 const waiting=(counts.blocked||0)+(counts.awaiting_approval||0);
 return [
  `${AGENT} 状态`,
  `- 执行器：${harnessLine}`,
  `- 任务：执行中 ${counts.running||0}，排队 ${counts.queued||0}，定时唤醒 ${counts.scheduled||0}，待处理 ${waiting}；近 24 小时新建 ${today.n}`,
  `- 近 24 小时未接单的呼叫：${pending.n}${harnessExtras}${extensionExtras}`,
  `看板：${dashboard}`,
 ].join('\n');
}
function memberWorkCommand(arg:string,ctx:{space:string,origin:any}){
 const on=!/^(关|off|关闭|停)/.test(arg);
 const chat=/本群|群/.test(arg)&&ctx.origin.chatId;
 setMemberWork(chat?'chat':'space',chat?ctx.origin.chatId:ctx.space,on);
 if(on)return `已开启：${chat?'本群':'这个公司所有群'}的成员找 ${AGENT} 办事会直接做（飞书文档、表格、消息等），不再逐条等你批准；代码推送、付费资源和对外提交仍需你批准。关闭：/成员办事 关`;
 return `已关闭${chat?'本群':'这个公司'}的成员办事授权，成员的修改类请求重新需要你批准。`;
}
function decisionCommand(head:string,arg:string,space:string){
 const t=findPending(space,arg);
 if(!t)return arg?'没有找到对应的待批准请求。':'当前没有唯一的待批准请求，请附上任务 ID 前几位。';
 decide(t,head==='/批准');
 return head==='/批准'?`已批准：${t.title}`:`已拒绝：${t.title}`;
}
// Owner commands answered by the control service itself, without spending model turns.
export function ownerCommand(command:string,ctx:{space:string,origin:any,sessionBase:string}){
 const [head,...rest]=command.trim().split(/\s+/);
 const arg=rest.join(' ');
 if(['/状态','/用量','/usage','/status'].includes(head))return statusReport();
 if(head==='/成员办事')return memberWorkCommand(arg,ctx);
 if(head==='/新会话'||head==='/reset'){
  rotateSession(ctx.sessionBase);
  return '已为此会话开启新上下文；历史记录与资料保留，可按需检索。';
 }
 if(head==='/批准'||head==='/拒绝')return decisionCommand(head,arg,ctx.space);
 return null;
}
function findPending(space:string,prefix:string){
 const rows=db.prepare("SELECT * FROM tasks WHERE status='awaiting_approval' AND (space_id=? OR ?='private') ORDER BY created DESC")
  .all(space,space) as any[];
 const hits=prefix?rows.filter(t=>t.id.startsWith(prefix.toLowerCase())):rows;
 return hits.length===1?hits[0]:null;
}
// The scheduler registers itself so an approved task starts at once.
let approvedHook:(()=>void)|null=null;
export function onApproved(fn:()=>void){approvedHook=fn;}
export function decide(t:any,approve:boolean){
 if(approve){
  // ownerApproved: he approved this very request (not a standing member-work grant), so it may write out like his own work.
  db.prepare("UPDATE tasks SET status='queued',approved=?,origin=json_set(origin,'$.ownerApproved',json('true'),'$.delegated',json('false')),updated=? WHERE id=?").run(now(),now(),t.id);
  event('approval','本人已批准任务',t.space_id,t.id);
  approvedHook?.();
 }else{
  db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id=?").run(now(),t.id);
  event('task','本人已拒绝请求',t.space_id,t.id);
 }
 const origin=JSON.parse(t.origin);
 if(channelOf(origin.platform)&&!origin.isPrivate&&origin.chatId){
  enqueue(origin,approve?`${OWNER}已批准，开始处理。`:`${OWNER}暂不批准这项请求。`,{taskId:null,kind:'notice'});
 }
}
export const approvalWords=/^(批准|同意|可以|ok|好|行|approve|yes)[。!！]*$/i;
export const rejectWords=/^(拒绝|不行|不批准|否|no|reject)[。!！]*$/i;

// ---- Patrol, loop guard, dashboard ----

const INBOX_DEFAULT=40;
const INBOX_MAX=100;
const INBOX_TEXT_MAX=1500;
// Messages Herald can read when patrolling. Private-space tasks see every company; others only their own.
export function inbox(w:any,b:any){
 const limit=Math.min(INBOX_MAX,Math.max(1,Number(b?.limit)||INBOX_DEFAULT));
 const params:any[]=[];
 let where='1=1';
 if(w.space_id!=='private'){where+=' AND m.space_id=?';params.push(w.space_id);}
 else if(b?.spaceId){where+=' AND m.space_id=?';params.push(String(b.spaceId));}
 if(b?.chatId){where+=' AND m.chat_id=?';params.push(String(b.chatId));}
 if(b?.since){where+=' AND m.created>?';params.push(new Date(b.since).toISOString());}
 if(b?.addressedOnly)where+=' AND (m.addressed=1 OR m.for_owner=1 OR m.implicit=1)';
 if(b?.unanswered)where+=' AND m.addressed=1 AND m.task_id IS NULL AND m.handled IS NULL';
 const sql='SELECT m.space_id,m.chat_id,c.name chat_name,c.kind chat_kind,m.message_id,m.sender_id,m.sender_name,m.sender_type,m.text,'
  +'m.created,m.addressed,m.for_owner,m.task_id,t.status task_status FROM chat_messages m '
  +'LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id LEFT JOIN tasks t ON t.id=m.task_id '
  +`WHERE ${where} AND c.kind!='p2p' ORDER BY m.created DESC LIMIT ?`;
 const rows=db.prepare(sql).all(...params,limit) as any[];
 const at=now();
 const messages=rows.reverse().map(r=>({
  ...r,created:local(r.created),text:r.text.slice(0,INBOX_TEXT_MAX),addressed:!!r.addressed,forOwner:!!r.for_owner,
 }));
 return {now:at,messages,spaces:[...new Set(rows.map(r=>r.space_id))]};
}


// Loop guard: at most N replies per hour to other agents in one chat, and never to our own messages.
// Overheard rounds on bots' messages count only against the overheard budget, so they never use up the replies to a bot
// that @s Herald (otherwise overheard rounds can fill the hour and leave a bot's @ unanswered).
// A run counts by what it cost as well: each AGENT_REPLY_USD of model work is one reply (at least one per run), since a
// bot's status lines can start many expensive runs while staying within the count limit.
// Cost is Claude's costUsd; runs that have not finished yet, and metered runs (billed in another currency), count as one.
const AGENT_REPLY_USD=2;
const AGENT_RUNS_SQL="SELECT t.usage FROM chat_messages m JOIN tasks t ON t.id=m.task_id WHERE m.app_id=? AND m.chat_id=? "
 +"AND m.sender_type='app' AND m.created>=? AND m.addressed=?";
function runWeight(usage:string|null){
 let usd=0;
 try{usd=Number(JSON.parse(usage||'{}').costUsd)||0;}catch{}
 return Math.max(1,usd/AGENT_REPLY_USD);
}
export function agentBudgetOk(appId:string,chatId:string,addressed=true){
 const since=new Date(Date.now()-HOUR_MS).toISOString();
 const runs=db.prepare(AGENT_RUNS_SQL).all(appId,chatId,since,addressed?1:0) as any[];
 const used=runs.reduce((sum,r)=>sum+runWeight(r.usage),0);
 return used<collabSettings().botRepliesPerHour;
}
const CHATS_SQL="SELECT c.*,(SELECT COUNT(*) FROM chat_messages m WHERE m.app_id=c.app_id AND m.chat_id=c.chat_id) messages "
 +"FROM chats c WHERE c.kind!='p2p' ORDER BY c.last_message DESC NULLS LAST";
const CALLS_SQL="SELECT m.space_id,m.chat_id,c.name chat_name,m.sender_name,m.sender_type,substr(m.text,1,300) text,m.created,"
 +"m.addressed,m.for_owner,m.implicit,m.task_id,m.handled,t.status task_status,t.result task_result FROM chat_messages m "
 +"LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id LEFT JOIN tasks t ON t.id=m.task_id "
 +"WHERE (m.addressed=1 OR m.for_owner=1 OR m.implicit=1) ORDER BY m.created DESC LIMIT 60";
export function collabState(){
 return {
  settings:collabSettings(),
  chats:db.prepare(CHATS_SQL).all(),
  calls:db.prepare(CALLS_SQL).all(),
  agents:db.prepare("SELECT * FROM agents ORDER BY kind,messages DESC LIMIT 80").all(),
 };
}
export function saveCollabSettings(p:any){
 setSetting('collab',{...getSetting('collab',{}),...p});
 event('config','协作设置已更新');
}
