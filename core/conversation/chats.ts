// Chats and what is heard in them: registerChat, record (store a chat message and decide whether it is addressed to
// Herald, for the owner, or overheard), chatContext (recent history for the model), and which conversation a chat maps
// to (sessionBase, sessionKeyFor). Part of the collab facade (collab.ts).
import {db, event, hash, collabSettings, rotateSession, sessionGeneration} from '../store.ts';
import {cacheWindow, sessionPolicy} from './cache-ttl.ts';
import {OWNER, profile, localTime} from '../profile.mjs';
import {sourceOf, taskAuthority, taskOrigin} from '../access/authority.ts';
const OWNER_NAMES=new Set([OWNER,profile.owner?.nickname,...(profile.owner?.aliases||[])].filter(Boolean).map((x:string)=>x.toLowerCase()));
const escapeRe=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

// Feishu content → readable text. Mentions become @名字 so the model sees who was addressed.

export const DAY_MS=86400e3;
export const HOUR_MS=36e5;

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
 mentionNames?:Record<string,string>,
 replyTo?:string|null,threadId?:string|null,created:string,isPrivate:boolean,source:'event'|'poll',backfill?:boolean,system?:boolean,
};

const MAX_STORED_TEXT=20000;
const INSERT_MESSAGE='INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,'
 +'reply_to,thread_id,created,source,addressed,for_owner,implicit) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
const UPSERT_AGENT="INSERT INTO agents VALUES(?,?,?,?,?,1) ON CONFLICT(app_id,open_id) DO UPDATE SET "
 +"name=excluded.name,kind=excluded.kind,seen=excluded.seen,messages=messages+1";
const UPSERT_MENTION_AGENT="INSERT INTO agents(app_id,open_id,name,kind,seen,messages) VALUES(?,?,?,'agent',?,0) "
 +"ON CONFLICT(app_id,open_id) DO UPDATE SET name=excluded.name,seen=excluded.seen "
 +"WHERE excluded.name!='' AND excluded.name!=open_id";
const AT_TAG_RE=/<at\s+user_id="([^"]+)"[^>]*>([^<]+)<\/at>/g;

function learnMentionNames(appId:string,m:Inbound,botOpenId:string){
 const pairs=new Map<string,string>();
 if(m.mentionNames){
  for(const [id,raw] of Object.entries(m.mentionNames)){
   const name=String(raw||'').trim();
   if(id&&name&&name!==id&&id!=='all'&&id!==botOpenId)pairs.set(id,name);
  }
 }
 if(m.text&&m.text.includes('<at')){
  for(const match of m.text.matchAll(AT_TAG_RE)){
   const id=match[1]?.trim(),name=match[2]?.trim();
   if(id&&name&&name!==id&&id!=='all'&&id!==botOpenId)pairs.set(id,name);
  }
 }
 if(!pairs.size)return;
 const stmt=db.prepare(UPSERT_MENTION_AGENT);
 for(const [id,name] of pairs)stmt.run(appId,id,name,m.created);
}

// A message is "for Herald" when it @s the bot, replies to something Herald sent, or arrives in a private chat.
export function record(space:string,appId:string,m:Inbound,botOpenId:string,ownerId:string){
 learnMentionNames(appId,m,botOpenId);
 let senderName=String(m.senderName||'').trim();
 if(!senderName&&m.senderId){
  const cached:any=db.prepare('SELECT name FROM agents WHERE app_id=? AND open_id=?').get(appId,m.senderId);
  if(cached?.name)senderName=String(cached.name).trim();
 }
 const id=hash(`feishu:${appId}:${m.messageId}`);
 const existing:any=db.prepare('SELECT * FROM chat_messages WHERE id=?').get(id);
 if(existing){
  if(!existing.sender_name&&senderName){
   db.prepare('UPDATE chat_messages SET sender_name=? WHERE id=?').run(senderName,id);
   existing.sender_name=senderName;
  }
  return {row:existing,fresh:false,implicitThread:false};
 }
 // Some channels address the owner's DM by open ID alone, before a chat ID is known.
 const repliedTo:any=m.replyTo?db.prepare(`SELECT * FROM outbox WHERE platform_message_id=?
  AND json_extract(origin,'$.appId')=? AND (json_extract(origin,'$.chatId')=?
   OR (?=1 AND json_extract(origin,'$.ownerDM')=1 AND json_extract(origin,'$.openId')=?))`)
  .get(m.replyTo,appId,m.chatId,m.isPrivate&&ownerId&&m.senderId===ownerId?1:0,m.senderId):null;
 // A topic thread Herald has answered in is a conversation with Herald: follow-ups there need no @.
 const inOurThread=!!m.threadId
  &&!!db.prepare('SELECT 1 FROM chat_messages WHERE app_id=? AND chat_id=? AND thread_id=? AND sender_id=? LIMIT 1')
   .get(appId,m.chatId,m.threadId,botOpenId);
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
 // Leading call: Latin aliases may directly precede non-ASCII/CJK characters (e.g. "Herald继续…").
 // Trailing vocative: for owner messages not directed at others, accept ", Alias" or " Alias" at the end
 // unless the preceding words clearly refer to the agent in the third person or as a selection/quote.
 const alias=callNames.map(escapeRe).join('|');
 const LATIN_ALIAS=/^[A-Za-z][A-Za-z0-9_-]*$/;
 const leadingCall=callNames.some(a=>{
  const tail=LATIN_ALIAS.test(a)?'(?=$|[\\s,，:：!！、?？]|[^\\x00-\\x7F])':'(?=$|[\\s,，:：!！、?？])';
  return new RegExp(`^${escapeRe(a)}${tail}`,'i').test(plain);
 });
 const lastLine=plain.split('\n').map(l=>l.trim()).filter(Boolean).at(-1)||'';
 const trailing=!!names&&lastLine.match(new RegExp(`^(.+?)([,，\\s])\\s*(?:${alias})[。.!！?？~～]*$`,'i'));
 const TRAILING_COMMA_REF=/(?:的是|就是|不是|而是|叫作?|称为|名为|比如|例如|譬如|包括)\s*$|\b(?:is|was|are|named|called|like|e\.g\.)\s*$/i;
 const TRAILING_SPACE_REF=/(?:研究|测试|调试|开发|升级|重启|部署|配置|安装|使用|讨论|分析|介绍|评价|提到|提及|关注|了解|认识|喜欢|怀疑|觉得|以为|针对|关于|比如|例如|譬如|包括|就是|不是|的是|而是|变成|成了|称为|叫作?|名为|让|说|问|找|用|把|给|跟|和|对|向|是|像|选|搞|弄|玩)[了过着呢吗]?\s*$|\b(?:is|was|are|be|being|been|about|for|with|to|of|from|by|like|as|ask|asking|tell|telling|say|saying|let|letting|use|using|study|studying|test|testing|debug|debugging|mention|mentioning|call|calling|called|named|try|trying)\s*$/i;
 const trailingCall=!!trailing&&(
  /[,，]/.test(trailing[2])
   ?!TRAILING_COMMA_REF.test(trailing[1].trim())
   :!TRAILING_SPACE_REF.test(trailing[1].trim())
 );
 // A leading call can name a recipient later in the sentence. Quoting an old
 // message while addressing somebody else does not assign us their work.
 const redirected=toOthers&&/^\s*(?:@|<at\b)/i.test(m.text);
 const calledByName=fromOwner&&m.senderType!=='app'&&!redirected&&!!names&&
  (leadingCall||(!toOthers&&trailingCall));
 const explicitAddressed=!m.system&&m.senderId!==botOpenId
  &&(m.isPrivate||m.mentions.includes(botOpenId)||(!!repliedTo&&!redirected)||calledByName);
 const implicitThread=!m.system&&m.senderId!==botOpenId&&!explicitAddressed&&inOurThread&&!toOthers&&m.senderType!=='app';
 const addressed=explicitAddressed||implicitThread;
 const forOwner=m.senderId!==ownerId&&m.mentions.includes(ownerId);
 // Implicit: not addressed, but the message names Herald or the owner (or @s the owner). Herald listens in and decides whether to speak.
 const implicit=!m.system&&!addressed&&!m.isPrivate&&m.senderId!==botOpenId
  &&((!fromOwner&&(forOwner||(inOurThread&&!toOthers)))||(!!names&&names.test(plain)));
 db.prepare(INSERT_MESSAGE).run(
  id,space,appId,m.chatId,m.messageId,m.senderId,senderName,m.senderType,
  fromOwner && m.isPrivate && ['question','ask'].includes(repliedTo?.kind) ? '【本人私信答复】' : m.text.slice(0,MAX_STORED_TEXT),JSON.stringify(m.mentions),
  m.replyTo||null,m.threadId||null,m.created,m.source,addressed?1:0,forOwner?1:0,implicit?1:0,
 );
 registerChat(appId,space,m.chatId,{kind:m.isPrivate?'p2p':undefined,last_message:m.created});
 if(m.senderId&&senderName&&m.senderId!==botOpenId){
  db.prepare(UPSERT_AGENT).run(appId,m.senderId,senderName,m.senderType==='app'?'agent':'person',m.created);
 }
 return {row:db.prepare('SELECT * FROM chat_messages WHERE id=?').get(id) as any,fresh:true,repliedTo,implicitThread};
}

// ---- Context and sessions ----

const CONTEXT_LINE_MAX=700;
const CONTEXT_RECENT_MAX=14000;
const CONTEXT_THREAD_MAX=6000;
const RECENT_SQL='SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND handled IS NOT \'denied\' AND created<=? AND created>? ORDER BY created DESC LIMIT ?';
const THREAD_SQL='SELECT * FROM (SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND handled IS NOT \'denied\' AND thread_id=? ORDER BY created DESC LIMIT 29) '
 +'UNION SELECT * FROM (SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND handled IS NOT \'denied\' AND thread_id=? ORDER BY created LIMIT 1) ORDER BY created';
const THREAD_INC_SQL='SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND handled IS NOT \'denied\' AND thread_id=? AND created<=? AND created>? ORDER BY created DESC LIMIT 29';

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
 // Warm continuation turns attach only incremental new thread replies; fresh sessions include root + latest 29.
 const thread=threadId
  ?(sinceIso
   ?(db.prepare(THREAD_INC_SQL).all(appId,chatId,threadId,beforeIso,sinceIso) as any[]).reverse()
   :(db.prepare(THREAD_SQL).all(appId,chatId,threadId,appId,chatId,threadId) as any[]))
  :[];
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
// Stable chat or topic identity. Rotating a session advances its generation.
export function sessionBase(space:string,origin:any){
 if(!origin?.chatId||(origin.implicit&&!origin.escalated))return '';
 const thread=origin.threadId?[origin.threadId]:[];
 const account=origin.isPrivate && origin.teamAdmission ? [{userId:origin.teamUserId ?? null, senderId:origin.senderId}] : [];
 const parts=[space,origin.platform,origin.appId,origin.chatId,!!origin.isPrivate,!!origin.globalGroup,...thread,...account];
 return hash(JSON.stringify(parts)).slice(0,24);
}
// A public quote identifies the message, not who may continue a worker or its private branch.
// An approval is good for one request, so even its original sender cannot extend it.
export function canContinueChat(source: any, target: any): boolean {
 if (!source || !target || source.space_id !== target.space_id || source.mode !== target.mode || source.mode === 'distill') return false;
 const a = taskOrigin(source), b = taskOrigin(target);
 if (!a.appId || !a.chatId || !a.senderId || !a.platform || sourceOf(a) !== 'chat' || sourceOf(b) !== 'chat') return false;
 if (a.ownerApproved || b.ownerApproved || a.approvedOperation || b.approvedOperation || a.test || b.test) return false;
 if (a.ownerAnswerId || b.ownerAnswerId || a.answeredByOwner || b.answeredByOwner) return false;
 if (source.session_key?.startsWith('listen-') || target.session_key?.startsWith('listen-')) return false;
 return a.chatId === b.chatId && a.appId === b.appId && a.platform === b.platform && a.senderId === b.senderId && a.teamUserId === b.teamUserId
  && !!a.isPrivate === !!b.isPrivate && !!a.globalGroup === !!b.globalGroup && !!a.isOwner === !!b.isOwner
  && (a.senderType === 'app') === (b.senderType === 'app')
  && taskAuthority(source) === taskAuthority(target);
}
const THREAD_SESSION_SQL=`SELECT t.session_key k FROM chat_messages m JOIN outbox o ON o.platform_message_id=m.message_id
 JOIN tasks t ON t.id=o.task_id WHERE m.thread_id=? AND m.app_id=? AND m.chat_id=? AND t.space_id=?
 AND t.mode!='distill' AND t.session_key IS NOT NULL AND t.session_key NOT GLOB 'listen-*'
 AND json_extract(t.origin,'$.appId')=m.app_id AND json_extract(t.origin,'$.chatId')=m.chat_id
 AND json_extract(t.origin,'$.platform')=? AND json_extract(t.origin,'$.senderId')=?
 AND json_extract(t.origin,'$.teamUserId') IS ?
 AND NOT coalesce(json_extract(t.origin,'$.implicit'),0) AND NOT coalesce(json_extract(t.origin,'$.escalated'),0)
 AND NOT coalesce(json_extract(t.origin,'$.ownerApproved'),0)
 AND NOT coalesce(json_extract(t.origin,'$.answeredByOwner'),0) AND json_extract(t.origin,'$.approvedOperation') IS NULL
 AND NOT EXISTS(SELECT 1 FROM tasks history WHERE history.session_key=t.session_key AND history.space_id=t.space_id
  AND coalesce(history.taint,'[]') NOT IN ('','[]'))
 ORDER BY m.created LIMIT 1`;
// The configured size limit always applies, independently of optional optimization.
export function rotationTokens(space:string,key:string,last:any,chat:boolean){
 const previous=taskOrigin(last);
 if(last.mode==='distill'||previous.implicit||previous.escalated||previous.ownerAnswerId)return 0;
 let tokens:number;
 try{tokens=Number(JSON.parse(last.usage||'{}').contextTokens);}catch{return 0;}
 if(!Number.isFinite(tokens)||tokens<=0)return 0;
 if(tokens>collabSettings().rotateTokens)return tokens;
 return sessionPolicy()?.rotate(tokens,chat,cacheWindow(key,space,last))?tokens:0;
}
export const sessionKeyFor=(space:string,origin:any,fallback:string)=>{
 // Overheard rounds run in an isolated lightweight session so they stay on the cheap listen model,
 // never serialize behind main-chat tasks, and never disturb the main conversation's prompt cache.
 if(origin?.implicit&&!origin?.escalated)return 'listen-'+String(fallback||'').slice(0,12);
 const base=sessionBase(space,origin);
 // Resume a topic in its current generation. The first reply supplies only the base key.
 if(!base)return fallback;
 const thread=origin?.threadId&&origin.senderId
  ?db.prepare(THREAD_SESSION_SQL).get(origin.threadId,origin.appId,origin.chatId,space,origin.platform,origin.senderId,origin.teamUserId ?? null)?.k
  :null;
 const key=()=>{
  const g=sessionGeneration(base);
  if(thread)return g?`${thread}-r${g}`:String(thread);
  return g?`${base}-g${g}`:base;
 };
 const current=key();
 const last:any=db.prepare("SELECT status,mode,origin,updated,usage,executor,execution_profile,execution_provider,execution_role FROM tasks WHERE space_id=? AND session_key=? ORDER BY updated DESC,rowid DESC LIMIT 1").get(space,current);
 if(!last||['queued','scheduled','running'].includes(last.status)||!rotationTokens(space,current,last,true))return current;
 rotateSession(base);
 return key();
};
export const local=(iso:string)=>localTime(iso);

/** A quote or transfer may target a fork only in the chat's current generation. */
export function currentChatBranch(task: any): boolean {
 const key = task?.session_key;
 if (!key) return false;
 const origin = taskOrigin(task);
 const current = sessionKeyFor(task.space_id, origin, task.id);
 if (key !== current && !key.startsWith(current + '~')) return false;
 if (origin.isOwner && origin.isPrivate) return true;
 return !db.prepare(`SELECT 1 FROM tasks WHERE space_id=? AND session_key IN (?,?)
  AND coalesce(taint,'[]') NOT IN ('','[]') LIMIT 1`).get(task.space_id, key, current);
}
