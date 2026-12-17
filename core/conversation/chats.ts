// Chats and what is heard in them: registerChat, record (store a chat message and decide whether it is addressed to
// Herald, for the owner, or overheard), chatContext (recent history for the model), and which conversation a chat maps
// to (sessionBase, sessionKeyFor). Part of the collab facade (collab.ts).
import {db, event, hash, collabSettings, rotateSession, sessionGeneration} from '../store.ts';
import {OWNER, profile, localTime} from '../profile.mjs';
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
// A chat keeps one conversation. It moves to a fresh one only when resuming would cost more than starting over with a
// hand-over: the prompt cache has gone cold (an hour) and the context is large. A 30-minute quiet gap used to start a
// new episode even with the cache warm, so conversations lasted 1.5–2 turns and kept losing what was said (owner 12-17).
const CACHE_WARM_MS=60*60e3;
export const COLD_KEEP_TOKENS=60000;
function coldAndBig(last:any){
 if(['queued','scheduled','running'].includes(last.status))return false;
 if(Date.now()-Date.parse(last.updated)<Math.max(CACHE_WARM_MS,collabSettings().episodeMinutes*60e3))return false;
 let context=0;
 try{context=Number(JSON.parse(last.usage||'{}').contextTokens)||0;}catch{}
 return context>COLD_KEEP_TOKENS;
}
export const sessionKeyFor=(space:string,origin:any,fallback:string)=>{
 const base=sessionBase(space,origin);
 // A follow-up inside a topic thread that Herald opened continues the conversation that answered there, in its current
 // generation: the thread's own base is what a finished task rotates (lifecycle.ts). Returning the thread's first key
 // as is ignored every rotation, so a long thread re-read 200–360k tokens on each message (12-14…16).
 if(origin?.threadId){
  const r:any=db.prepare(THREAD_SESSION_SQL).get(origin.threadId,space);
  if(r?.k){
   const g=base?sessionGeneration(base):0;
   return g?`${r.k}-r${g}`:r.k;
  }
 }
 if(!base)return fallback;
 const key=()=>{
  const g=sessionGeneration(base);
  return g?`${base}-g${g}`:base;
 };
 const last:any=db.prepare("SELECT status,updated,usage FROM tasks WHERE session_key=? ORDER BY updated DESC LIMIT 1").get(key());
 if(last&&coldAndBig(last))rotateSession(base);
 return key();
};
export const local=(iso:string)=>localTime(iso);
