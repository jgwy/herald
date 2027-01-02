import {wakeOutbox} from '../db/outbox-wake.ts';
export {onEnqueue} from '../db/outbox-wake.ts';
// Everything Herald says: enqueue (every outgoing message, through the outbound leak check), outboundProblems,
// stripMarker, plainPaths, alreadySent (a final answer that repeats what send_message said), unbackedClaims,
// ownerDestination / notifyOwner. Part of the collab facade (collab.ts).
import {getLocale,t as tr,localeForOrigin,translate,withLocale,type Locale} from '../i18n/server.ts';
import {randomUUID} from 'node:crypto';
import {channelOf, type RichMessage} from '../channel.ts';
import {validCardForm} from './card-fields.ts';
import {db, credential, event, now, root} from '../store.ts';
import {dirname, resolve} from 'node:path';
import {extensionOutboundChecks, outboundRewrite} from '../extensions.ts';
import {AGENT, profile, CLI_KEY_RE} from '../profile.mjs';
import {spaceOwnerDestination} from './owner-destination.ts';
import {peerSpaces} from '../access/disclosure.ts';
import {quotesOwnerAnswer} from './owner-answer.ts';
import {MIN_COMPARED_BIGRAMS, bigrams, sharedShare, sameReplyTarget, claimDescription} from './sent-checks.ts';
// ---- Outbound ----

export {ownerDestination,spaceOwnerDestination} from './owner-destination.ts';

/** A notice to the owner's private chat (preferring the space's own bot when specified, else the supervisor bot). */
export function notifyOwner(text:string,scope?:string|{space?:string|null;configSpace?:string|null;platform?:string|null}){
 const space=typeof scope==='string'?scope:(scope?.configSpace||scope?.space||null);
 const platform=typeof scope==='object'&&scope?scope.platform:null;
 const dest=spaceOwnerDestination(space,platform);
 if(dest)enqueue(dest,text,{kind:'notice'});
}
// Every message Herald sends passes the outbound check. Routing markers never reach a chat, a "stay silent" answer is not
// sent, and nothing about Herald's own internals or any secret goes to anyone but the owner. A prompt rule alone did not
// keep the model, harness, containers, platform-access details or raw markers out of groups.
const MARKER=/^\s*(?:\[群内\]|【群内】|\[话题\]|【话题】)\s*/;
const SILENT=/(^|\n)[ \t]*(\[静默\]|【静默】|NO_REPLY)[ \t]*(\n|$)/;
const LEADING_SILENT=/^(?:[ \t]*(?:\[静默\]|【静默】|NO_REPLY)[ \t]*\r?\n)+/;
const META_ONLY=/\b(?:no (?:reply|response) (?:needed|required)|stay silent|avoid (?:a )?duplicate repl(?:y|ies)|not addressed to me)\b|按(?:规则|约定)|(?:没有|不是)在?问我|(?:不需要|无需|不用|不必)我?(?:回复|回应|回答|答复)|只是(?:抄送|告知|通知)|告知消息|通知消息|保持静默|我(?:应该|该|可以)(?:简短)?回|避免重复发/i;
export function stripLeadingSilentLines(body:string){
 const m=body.match(LEADING_SILENT);
 if(!m)return body;
 const rest=body.slice(m[0].length).trim();
 if(!rest||SILENT.test(rest))return body;
 const lines=rest.split('\n').map(l=>l.trim()).filter(Boolean);
 if(lines.every(l=>META_ONLY.test(l)))return body;
 return rest;
}
// Deployment words the check also holds (profile.privacy): the server's own addresses, outside platforms' names (as
// in "my <platform> token") and credential names that are a leak on their own.
export function esc(x:string){return String(x).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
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
// Short internal names can also appear as execution labels.
const SELF_AS_RUNTIME=SELF_NAMES?`(?<![A-Za-z])(?:${SELF_NAMES})(?![A-Za-z])\\s*(?:蜂群|集群|执行器|引擎|后端|底座|模型|子代理|分身|agent|harness|swarm)`:'';
// This server's own folders: the data root, the install folder around the app (e.g. /opt/<name> for /opt/<name>/app,
// else the app folder), the containers' fixed MCP mount and the /dev/shm scratch dirs. Only folders two or more levels
// deep (a top-level /app or /data is too common in ordinary text), and only as whole path segments: not inside a word
// or URL ("github.com/apple"), not followed by more letters ("/srv/heraldx").
const APP_DIR=resolve('.');
const depth=(p:string)=>p.split('/').filter(Boolean).length;
const INSTALL_DIR=depth(APP_DIR)>=3?dirname(APP_DIR):APP_DIR;
const HOST_PREFIXES=[root,INSTALL_DIR,'/opt/herald-mcp','/dev/shm/herald'].filter(p=>depth(p)>=2);
const PATHS=`(?<![\\w.])(?:${alt(HOST_PREFIXES)})(?!\\w)`;
// Only keep hard blocks for genuine secrets/credentials, server paths/addresses,
// unescaped internal control tags, and cross-space / private taint leaks.
const CLI_KEY_PREFIXES=[...new Set([CLI_KEY_RE,'tic_','herald_'])].join('|');
const SECRET_PREFIX=new RegExp(
 String.raw`(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{15,}|(?:`+CLI_KEY_PREFIXES+String.raw`)[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})|-----BEGIN [A-Z ]*PRIVATE KEY-----`,
);
const SECRET_KV=/(?<![A-Za-z0-9_-])Bearer\s+[A-Za-z0-9._~+\/-]{20,}|(?<![A-Za-z0-9_-])(?:app_?secret|password|passwd|secret_?key|access_?key)\s*[:=]\s*\S{6,}/i;
const LEAKS:[string,RegExp|RegExp[]][]=[
 ['密钥或凭据',[SECRET_PREFIX,SECRET_KV]],
 ['服务器内部路径或地址',new RegExp(SERVER?`${PATHS}|${SERVER}`:PATHS)],
 ['内部标记或规则',/\[(?:QQ delivery|Same conversation|Missing attachment|Owner-approved|Not the owner)\]|A worker cannot supply this argument|【(?:旁听|来源|权限|补交|先回执|QQ 规则|同一聊天里还没结束的任务|Overheard|Source|Receipt first|Owner-approved|Not the owner|Open tasks in this chat|Other warm sessions in this chat|Member work|Member Q&A|Scheduled wake|Quick check|Ground facts|Hand-over)】|此参数不允许由执行容器提供/],
 // Only match explicit internal instructions to avoid filtering conversational phrasing.
 ['自述的规则推理',/(?<!`)\[静默\](?!`)|(?<!`)【静默】(?!`)/],
 ['平台访问细节',new RegExp(`平台凭据|platform credential|${TERMS?TERMS+'|':''}宿主机给的${PLATFORMS?`|${SELF}[^。！？\\n]{0,20}(?:${PLATFORMS})[^。！？\\n]{0,20}(?:凭据|token|令牌|登录态|AccessKey|\\bAK\\b)`:''}`,'i')],
];
// Keep policy identifiers stable. Render them in the language of the person
// reading the decision, which can differ from the original recipient.
const reasonNames = new Map([
 ['密钥或凭据','secret or credential'],
 ['服务器内部路径或地址','internal server path or address'],
 ['内部标记或规则','internal marker or rule'],
 ['内部编排或记账','internal coordination or accounting'],
 ['自述的规则推理','private instruction details'],
 ['自身模型、框架或运行环境','model, framework or runtime details'],
 ['平台访问细节','platform access details'],
 ['本人私信答复原文','the owner’s private answer'],
]);
function reasonText(label:string,locale:Locale) {
 const other = /^其他公司的名称（(.+)）$/.exec(label);
 const en = other ? 'another company’s name ('+other[1].replaceAll('、',', ')+')' : reasonNames.get(label) || claimDescription(label);
 return translate(locale, en, label);
}
// Suppress near-duplicate replies across tasks in the same group thread.
const ECHO_WINDOW_MS=3*60e3;
const ECHO_SHARE=0.88;
function echoOfSibling(o:any,body:string,opts:any){
 if((opts.kind||'result')!=='result'||!o?.chatId||o.isPrivate||isOwnerDestination(o)||opts.attachments?.length)return false;
 const mine=bigrams(body);
 if(mine.size<MIN_COMPARED_BIGRAMS)return false;
 const since=new Date(Date.now()-ECHO_WINDOW_MS).toISOString();
 const rows=db.prepare("SELECT body,origin FROM outbox WHERE json_extract(origin,'$.chatId')=? AND coalesce(json_extract(origin,'$.threadId'),'')=? AND (task_id IS NULL OR task_id!=?) AND status IN ('sent','pending','sending','unknown') AND created>=? AND (status='sent' OR not_before IS NULL OR not_before<=?) LIMIT 40").all(o.chatId,o.threadId||'',opts.taskId??'',since,now()) as any[];
 return rows.some(r=>{if(!sameReplyTarget(o,JSON.parse(r.origin)))return false;const other=bigrams(r.body);return sharedShare(mine,other)>=ECHO_SHARE&&sharedShare(other,mine)>=ECHO_SHARE;});
}
export function isOwnerDestination(o:any){
 return !!(o?.privateOnly||o?.ownerDM||(o?.isPrivate&&o.senderId&&o.senderId===credential(o.configSpace,o.platform)?.ownerId));
}
// Only check configured company markers against scopes actually read by this task.
// Global groups can see all companies. Exclude the public dashboard address.
const MARKERS=Object.entries((profile as any).companyMarkers||{})
 .filter(([k,v])=>!k.startsWith('_')&&Array.isArray(v)) as [string,string[]][];
// A name the asker used in the request itself may be echoed back (a QQ group asking for one company's member list).
const HOST=String(profile.publicUrl||'').replace(/^https?:\/\//,'').replace(/\/.*$/,'');
const PUBLIC_URL=HOST?new RegExp(`https?:\\/\\/${esc(HOST)}\\S*`,'gi'):null;
const MAX_NAMED_COMPANIES=3;
function otherCompany(origin:any,body:string,asked:string,read:string[]){
 if(origin?.globalGroup||!origin?.configSpace)return [];
 const text=PUBLIC_URL?body.replace(PUBLIC_URL,''):body;
 const peers=peerSpaces(origin.configSpace);
 return MARKERS
  .filter(([space])=>!peers.includes(space)&&read.includes(space))
  .flatMap(([,words])=>words.filter(w=>text.includes(w)&&!asked.includes(w)))
  .slice(0,MAX_NAMED_COMPANIES);
}
/** `read`: the scopes the sending task read (tasks.taint). */
export function outboundProblems(origin:any,body:string,asked='',read:string[]=[],task:any=null){
 return policyReasons(origin,body,asked,read,task).map(label=>reasonText(label,getLocale()));
}
function policyReasons(origin:any,body:string,asked:string,read:string[],task:any) {
 if(isOwnerDestination(origin))return [];
 if(quotesOwnerAnswer(task,body))return ['本人私信答复原文'];
 const other=otherCompany(origin,body,asked,read);
 const leaks=LEAKS.filter(([,rx])=>Array.isArray(rx)?rx.some(r=>r.test(body)):rx.test(body)).map(([k])=>k);
 const pluginReasons=extensionOutboundChecks(origin,body,{task,read});
 return [...leaks,...other.length?[`其他公司的名称（${other.join('、')}）`]:[],...pluginReasons];
}
export function taintOf(task:any):string[]{
 try{return JSON.parse(task?.taint||'[]');}catch{return [];}
}
export const stripMarker=(body:string)=>body.replace(MARKER,'');

const ASKED_MAX=4000;
const HELD_QUOTE_MAX=3000;
const INSERT_OUTBOX='INSERT INTO outbox(id,task_id,origin,body,created,kind,ref,attachments,status,error,rich,not_before,card_scope) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)';
// A held message goes to the owner through that space's own bot when it can DM him (else the supervisor bot).
function sendHeldToOwner(o:any,body:string,error:string,problems:string[],taskId:string|null,taskSpace?:string|null){
 event('error',`${error}（${String(o.chatId||'').slice(-6)}）`,null,taskId);
 const dest=spaceOwnerDestination(taskSpace||o.configSpace,o.platform);
 const chat:any=o.chatId&&db.prepare('SELECT name FROM chats WHERE app_id=? AND chat_id=?').get(o.appId,o.chatId);
 if(!dest)return;
 const locale=localeForOrigin(dest);
 const where=chat?.name?translate(locale,'“{name}”','「{name}」',{name:chat.name}):o.isPrivate
  ? translate(locale,'a direct message to {name}','和{name}的私聊',{name:o.senderName||translate(locale,'the recipient','对方')})
  : translate(locale,'a group','一个群');
 const notice=translate(locale,
  'A message for {where} was withheld by the outbound check ({reasons}). Review the original before forwarding it yourself.\n\n{text}',
  '有一条要发到{where}的消息被外发检查拦下（{reasons}），没有发出。原文如下，确认无碍的话你可以自己转发：\n\n{text}',
  {where,reasons:problems.map(label=>reasonText(label,locale)).join(locale==='en'?', ':'、'),text:body.slice(0,HELD_QUOTE_MAX)});
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,kind) VALUES(?,?,?,?,?,?)')
  .run(randomUUID(),taskId,JSON.stringify(dest),notice,now(),'message');
}
// Every text a structured message shows, for the outbound check (it may say more than the plain body).
function richText(r:RichMessage){
 const fields=(r.fields||[]).map(f=>`${f.label} ${f.value}`);
 const links=(r.links||[]).map(l=>`${l.label} ${l.url}`);
 const timeline=(r.timeline||[]).flatMap(x=>[x.time,x.label,x.detail,x.badge,...x.items||[]]);
 const form=(r.form?.fields||[]).flatMap(f=>[
  f.label,'placeholder' in f && f.placeholder,...(Array.isArray(f.initial)?f.initial:[f.initial]),
  ...(f.type === 'select' || f.type === 'multiSelect' ? f.options.flatMap(option=>[option.label,option.value]) : []),
 ]);
 const buttons=(r.buttons||[]).map(b=>b.label);
 return [r.title,r.subtitle,r.tag,r.image?.url,r.image?.alt,r.image?.caption,r.image?.key,r.headline,...r.lines||[],...fields,...timeline,r.more?.title,...r.more?.lines||[],
  ...form,r.form?.submit,...buttons,...links,r.note].filter(Boolean).join('\n');
}
// Unsupported controls must not silently disappear from an interactive form.
// Legacy channels without a capability declaration retain their own renderer.
function canDeliverCard(platform: string, r: RichMessage) {
 if (typeof r.title !== 'string' || (r.subtitle !== undefined && typeof r.subtitle !== 'string')) return false;
 if (r.tag !== undefined && (typeof r.tag !== 'string' || r.tag.length > 40)) return false;
 if (r.links && (!Array.isArray(r.links) || r.links.some(link=>{
  if (typeof link?.label !== 'string' || !link.label.trim() || link.label.length>200 ||
      typeof link.url !== 'string' || link.url.length>2048) return true;
  const url=URL.parse(link.url);
  return !url || !['http:','https:'].includes(url.protocol) || !!url.username || !!url.password;
 }))) return false;
 if (r.image) {
  if (typeof r.image.alt !== 'string' || !r.image.alt.trim() || (r.image.caption !== undefined && typeof r.image.caption !== 'string')) return false;
  if (r.image.url !== undefined) {
   if (r.image.key !== undefined || typeof r.image.url !== 'string' || r.image.url.length > 2048) return false;
   const url = URL.parse(r.image.url);
   if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
  } else if (typeof r.image.key !== 'string' || !/^[a-zA-Z0-9_.-]{1,256}$/.test(r.image.key)) return false;
 }
 if (r.timeline && (!Array.isArray(r.timeline) || r.timeline.some(item => typeof item?.label !== 'string'
   || (item.items !== undefined && (!Array.isArray(item.items) || item.items.some(text=>typeof text!=='string')))))) return false;
 if (r.form && !validCardForm(r.form)) return false;
 const features = channelOf(platform)?.cards;
 if (!features) return true;
 if (!features.length) return false;
 return (!r.image || features.includes('image')) && (!r.subtitle || features.includes('subtitle'))
  && (!r.buttons?.length || features.includes('buttons')) && (!r.buttonLayout || features.includes('buttonLayout'))
  && (!r.timeline?.length || features.includes('timeline'))
  && (!r.form || r.form.fields.every(f=>features.includes(f.type || 'text')));
}
// hold: problems the caller found itself (unbackedClaims), held like the outbound check's own.
// rich: the same message in structured form, for channels that render it (core/channel.ts RichMessage); body stays the full text.
type EnqueueOpts={taskId?:string|null,kind?:string,ref?:string|null,replyTo?:string|null,attachments?:{path:string,name:string}[],hold?:string[],rich?:RichMessage,notBefore?:string|null,
 /** For standalone reply buttons, the sending extension's name. Forms use form.extension. */
 cardIssuer?:string};

export function cardDestination(o:any) {
 const recipient = o.ownerDM ? o.openId : o.senderId;
 if (!recipient || !o.isPrivate || (!o.chatId && !o.ownerDM)) return null;
 // A direct message to the owner can be addressed by open ID or by the bot's private chat ID.
 const owner = credential(o.configSpace,o.platform)?.ownerId === recipient;
 return owner ? ['owner',recipient] : ['chat',o.chatId,recipient,o.teamUserId || null];
}

/** Scope only interactive private messages. Approvals, decisions and questions have their own lifecycles. */
function cardScope(o:any, rich:RichMessage|undefined, opts:EnqueueOpts, task:any) {
 if (!rich || !o.isPrivate || !o.configSpace || !o.appId || opts.ref ||
     !['result','notice','message'].includes(opts.kind || 'result') ||
     !channelOf(o.platform)?.cards?.includes(rich.supersedeKey?'supersede':'close')) return null;
 const issuer = rich.form ? ['form',rich.form.extension]
  : !rich.buttons?.length ? null
  : opts.cardIssuer ? ['extension',opts.cardIssuer] : task ? ['task',task.id] : null;
 if (!issuer || (!rich.supersedeKey && issuer[0]==='task')) return null;
 const destination=cardDestination(o);
 if (!destination) return null;
 return JSON.stringify([o.configSpace,o.platform,o.appId,destination,task?.space_id || o.configSpace,issuer,rich.supersedeKey]);
}

// Feishu (and others) take everything up to the next space into an auto-link, so 「https://x/y：说明」 linked the words
// too. A URL followed directly by a non-ASCII character gets a space; code blocks stay.
const URL_THEN_TEXT=/(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+)(?=[^\x00-\x7f])/g;
// Replace internal paths (including file:// links and bare file:// URLs) with readable labels outside owner chats.
// Keep CLI download paths and exclude non-internal URL components and host names.
const CONTAINER_PATH=/`?(?<![\w.~:/-])\/(library|workspace|session|herald)(?![\w.-])(?:\/[^\s`'"<>）)】，。；：:!！?？]*)?`?/g;
const PATH_WORDS:Record<string,string>={library:'知识库',workspace:'工作区',session:'工作区',herald:'系统内部'};
const FILE_URL_BODY=String.raw`file:\/\/(?:localhost)?\/[^\s`+'`'+String.raw`'"<>\\）)】，。；：:!！?？]+`;
const MD_FILE_LINK=new RegExp(`\\[([^\\]\\n]+)\\]\\((${FILE_URL_BODY})\\)`,'g');
const BARE_FILE_URL=new RegExp('`?('+FILE_URL_BODY+')`?','g');
function internalFileKind(url:string):string|null{
 const path=url.replace(/^file:\/\/(?:localhost)?/,'').replace(/[#?].*$/,'');
 const segments=[...path.matchAll(/\/(library|workspace|session|herald)(?=$|\/)/g)].map(m=>m[1]);
 for(const preferred of ['workspace','session','library','herald']){
  if(segments.includes(preferred))return preferred;
 }
 if(HOST_PREFIXES.some(p=>path===p||path.startsWith(p+'/')))return 'herald';
 return null;
}
function pathLabel(kind:string){
 if(getLocale()==='en')return kind==='library'?'(knowledge base)':kind==='herald'?'(internal system)':'(workspace)';
 return `（${PATH_WORDS[kind]}）`;
}
export function plainPaths(text:string){
 return text
  .replace(MD_FILE_LINK,(m,label:string,url:string)=>{
   const kind=internalFileKind(url);
   if(!kind)return m;
   const clean=label.trim().replace(/^`+|`+$/g,'');
   return clean?'`'+clean+'`':pathLabel(kind);
  })
  .replace(BARE_FILE_URL,(m,url:string)=>{
   const kind=internalFileKind(url);
   return kind?pathLabel(kind):m;
  })
  .replace(CONTAINER_PATH,(_m,kind:string)=>pathLabel(kind));
}
export function spaceAfterUrls(text:string){
 return String(text).split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part,i)=>i%2?part:part.replace(URL_THEN_TEXT,'$1 ')).join('');
}
export function prepareOutbound(o:any,body:string,input?:RichMessage){
 body=spaceAfterUrls(stripMarker(body));
 // Anyone but the owner: the extensions' outbound rewrites first (e.g. aliases for names that must not go out).
 const owner=isOwnerDestination(o);
 const rewrite=(text:string)=>{
  if(owner)return text;
  const output=outboundRewrite(text,o);
  return o.cli?output:plainPaths(output);
 };
 body=rewrite(body);
 if(!input)return {body};
 try {
  const rich:RichMessage=JSON.parse(rewrite(spaceAfterUrls(JSON.stringify(input))));
  // A text rewrite must not retarget a form or change the meaning of an option.
  if ((input.form || rich.form) && JSON.stringify(input.form) !== JSON.stringify(rich.form)) return {body};
  if (typeof input.supersedeKey !== 'string' || !input.supersedeKey.trim() || input.supersedeKey.length > 80
      || rich.supersedeKey !== input.supersedeKey) delete rich.supersedeKey;
  else rich.supersedeKey = input.supersedeKey.trim();
  if(canDeliverCard(o.platform,rich))return {body,rich};
 } catch { /* Invalid structured data falls back to the checked body. */ }
 return {body};
}
export function outboundCardProblems(origin:any,task:any,body:string,rich?:RichMessage){
 const asked=String(task?.prompt||'').slice(0,ASKED_MAX);
 return policyReasons(origin,rich?body+'\n'+richText(rich):body,asked,taintOf(task),task);
}
export function enqueue(origin:any,body:string,opts:EnqueueOpts={}){
 const id=randomUUID();
 const task:any=opts.taskId&&db.prepare("SELECT id,space_id,prompt,taint,origin,json_extract(origin,'$.test') testing FROM tasks WHERE id=?").get(opts.taskId);
 // A notification can target the supervisor even when its source is a CLI test. Keep it in that request's terminal.
 if(task?.testing||origin?.test){
  if(opts.taskId)event('cli_message',body,task?.space_id||null,opts.taskId);
  return id;
 }
 if(!origin)return null;
 return withLocale(localeForOrigin(origin,task?.space_id),()=>queueMessage(id,origin,task,body,opts));
}
function queueMessage(id:string,origin:any,task:any,body:string,opts:EnqueueOpts) {
 const o={...origin};
 if(opts.replyTo!==undefined)o.messageId=opts.replyTo;
 const prepared=prepareOutbound(o,body,opts.rich);
 body=prepared.body;
 const rich=prepared.rich;
 const echo=echoOfSibling(o,body,opts);
 body=stripLeadingSilentLines(body);
 const silent=(SILENT.test(body)&&!opts.attachments?.length)||echo;
 const problems=silent?[]:[...outboundCardProblems(o,task,body,rich),...opts.hold||[]];
 const status=silent?'silent':problems.length?'held':'pending';
 const error=echo?tr('Skipped a near-duplicate of another task’s recent group message.','另一个任务刚在这个群里发过几乎一样的内容，未重复发送')
  :silent?tr('The reply requested silence and was not sent.','回复里带了静默标记，未发送')
  :problems.length?tr('Outbound check blocked delivery: ','外发检查拦下：')+problems.map(label=>reasonText(label,getLocale())).join(tr(', ','、')):'';
 const attachments=opts.attachments?.length?JSON.stringify(opts.attachments):null;
 db.prepare(INSERT_OUTBOX).run(id,opts.taskId??null,JSON.stringify(o),body,now(),opts.kind||'result',opts.ref??null,attachments,status,error,rich?JSON.stringify(rich):null,opts.notBefore??null,cardScope(o,rich,opts,task));
 if(problems.length)sendHeldToOwner(o,body,error,problems,opts.taskId??null,task?.space_id??null);
 if(status!=='silent')wakeOutbox();
 return id;
}

// A task's final answer is posted as its result; when the task already said it with send_message in the same chat, a
// second copy is noise (the same answer twice, or "已经作为附件发到群里…" after the attachment itself). Returns why the
// result should stay unsent, or null.
