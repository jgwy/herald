// What a task is told: where the message came from, the conversation around it, sibling tasks in the same chat,
// hand-overs between executors, and the model/effort choice per turn.
// Entry points: buildPrompt (a task's full turn prompt), placeReply (where a reply goes), chatSiblings / noticeSiblings /
// takeNotices / orphanNotices (messages between tasks of one chat), handoff (executor hand-over), taskRole / modelChoice /
// noteSessionRun / listenActive / quietListen (model and effort per turn), receiptReminder, linksIn, goal, isRedelivery.
import {harnessModel,roleEffort,type Role} from '../harness.ts';
import {chatContext} from './collab.ts';
import {db, getSetting, now, setSetting} from '../store.ts';
import {randomUUID} from 'node:crypto';
import {attachmentNote} from './attachments.ts';
import {ownerWriteNote} from '../container/egress.ts';
import {AGENT,OWNER,TZ_LABEL,localTime,sceneLabel,sceneOf} from '../profile.mjs';
import {GROUND,messageNotes} from '../../prompts/turn.mjs';
import {channelOf} from '../channel.ts';
import {fromHook,linkedCliAccount,linkedChatIdentities} from '../access/who.ts';
import {spokenResult} from '../knowledge/memory.ts';

// Where a group reply goes. Default: in the group, quoting the asker's message (people want answers in the group, not in
// a topic thread). A topic thread is used when the question was asked inside one, or when the agent asks for one
// ([话题] / thread=true), which the prompt says to do when the reply concerns only this matter and nobody else in the group.
// [群内] inside a topic sends a fresh group message instead.
const GROUP_MARK=/^\s*(?:\[群内\]|【群内】)\s*/;
const THREAD_MARK=/^\s*(?:\[话题\]|【话题】)\s*/;
export function placeReply(origin:any,text:string,thread?:boolean){
 const toGroup=GROUP_MARK.test(text)||thread===false;
 const toThread=!toGroup&&(THREAD_MARK.test(text)||thread===true);
 const body=text.replace(GROUP_MARK,'').replace(THREAD_MARK,'');
 // Platforms whose group replies attach to the message or topic (Channel.threads).
 const threadedGroup=!!channelOf(origin?.platform)?.threads&&!origin.isPrivate&&!!origin.chatId;
 if(!threadedGroup)return {body,origin};
 // Asked inside a topic: a reply to any message in it lands in that topic, so "to the group" must be a fresh message.
 if(origin.threadId){
  if(!toGroup)return {body,origin};
  return {body,origin:{...origin,messageId:null,threadId:null,inThread:false}};
 }
 if(!origin.messageId)return {body,origin};
 return {body,origin:{...origin,inThread:toThread}};
}
/** Where a scheduled task's post goes (not into the old topic it was handed over in): a fresh group message unless it
 * asks for the topic ([话题] / thread=true). */
export function placeWoken(origin:any,text:string,thread?:boolean){
 if(THREAD_MARK.test(text)||thread===true)return placeReply(origin,text,thread);
 const placed=placeReply(origin,text,false);
 if(origin?.isPrivate||!origin?.chatId)return placed;
 return {body:placed.body,origin:{...placed.origin,messageId:null,threadId:null,inThread:false}};
}
// Other unfinished tasks from the same chat: running branches, and work that is asleep until a scheduled wake.
db.exec('CREATE TABLE IF NOT EXISTS task_notices(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,from_task TEXT,text TEXT NOT NULL,created TEXT NOT NULL,delivered TEXT)');
// Dispatch and sibling lookups filter tasks by status; session continuity looks them up by session key.
db.exec('CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status,space_id); CREATE INDEX IF NOT EXISTS tasks_session ON tasks(session_key,updated); CREATE INDEX IF NOT EXISTS task_notices_task ON task_notices(task_id,delivered)');
const SIBLINGS_SQL="SELECT id,prompt,status,next_wake,created FROM tasks WHERE id!=? AND space_id=? AND mode!='distill' AND json_extract(origin,'$.chatId')=? AND status IN ('running','scheduled') ORDER BY created";
export function chatSiblings(t:any,origin:any){
 if(!origin.chatId||t.mode==='distill')return [];
 return db.prepare(SIBLINGS_SQL).all(t.id,t.space_id,origin.chatId) as any[];
}
// Other conversations of this chat whose prompt cache is still warm (last turn within the hour): a topic thread, a
// branch that ran while the main one was busy, a recent request. The new message can be handed to one of them
// (transfer) instead of being answered here without that context (owner 12-17: "主对话…必须要拥有转接会话的能力").
const WARM_SQL="SELECT id,session_key,title,updated FROM tasks t WHERE id!=? AND space_id=? AND json_extract(origin,'$.chatId')=? AND session_key IS NOT NULL "
 +"AND session_key!=? AND status='complete' AND mode!='distill' AND updated>? AND coalesce(json_extract(origin,'$.test'),0)=0 "
 +"AND NOT EXISTS(SELECT 1 FROM tasks s WHERE s.session_key=t.session_key AND coalesce(s.taint,'[]') NOT IN ('','[]')) "
 +"AND updated=(SELECT max(updated) FROM tasks u WHERE u.session_key=t.session_key) ORDER BY updated DESC LIMIT 5";
const WARM_MS=60*60e3;
export function warmSessions(t:any,origin:any){
 if(!origin.chatId||t.mode==='distill'||origin.implicit||origin.transferred)return [];
 return db.prepare(WARM_SQL).all(t.id,t.space_id,origin.chatId,t.session_key||'',new Date(Date.now()-WARM_MS).toISOString()) as any[];
}
export const goal=(p:string)=>String(p).split('\n\n【唤醒】')[0].replace(/\s+/g,' ').slice(0,220);
// Messages for a running task are handed over with its next tool result (shell, send, inbox …).
export function takeNotices(taskId:string){
 const rows=db.prepare('SELECT id,text FROM task_notices WHERE task_id=? AND delivered IS NULL ORDER BY id').all(taskId) as any[];
 if(!rows.length)return null;
 for(const r of rows)db.prepare('UPDATE task_notices SET delivered=? WHERE id=?').run(now(),r.id);
 return rows.map(r=>r.text).join('\n\n');
}
// A task that ends before a hand-over reached it: the message is picked up again in that task's own conversation.
const INSERT_REDELIVERY='INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved,session_key,executor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
export function orphanNotices(task:any){
 for(const r of db.prepare('SELECT * FROM task_notices WHERE task_id=? AND delivered IS NULL').all(task.id) as any[]){
  db.prepare("UPDATE task_notices SET delivered='orphaned' WHERE id=?").run(r.id);
  const src:any=db.prepare('SELECT * FROM tasks WHERE id=?').get(r.from_task);
  if(!src||isRedelivery(src))continue;
  let so:any={};
  try{so=JSON.parse(src.origin);}catch{}
  if(so.implicit)continue;
  const n=now();
  db.prepare(INSERT_REDELIVERY)
   .run(randomUUID(),src.space_id,('接续：'+src.title).slice(0,120),redeliveryPrompt(src),'queued',src.mode,src.origin,
    n,n,src.approved,task.session_key,'claude-code');
 }
}
// The 补交 prompt: the source task's message, with what that other branch answered.
function redeliveryPrompt(src:any){
 return `【补交】同一聊天里的这条消息转给了你（另一分支 ${src.id.slice(0,8)} ${src.result?`当时的回复：「${String(src.result).replace(/\s+/g,' ').slice(0,160)}」`:'也收到了，可能只回一句转交确认'}），但你上一轮结束前没收到它。先看对话记录：${AGENT} 已经实际回答或办完了才只回复「[静默]」——「已交给正在做的那一路」这类转交确认不算处理，别的 agent 回答了它们自己的部分也不算；否则由你按它继续：\n`+src.prompt;
}

// Prompt = where the message came from + the recent conversation + the request. It never starts with "/", so executors don't treat it as a slash command.
// Links people put in the conversation (docs, sheets, pages): listed up front so they get read instead of guessed at.
const MAX_LINKS=12;
export function linksIn(...texts:string[]){
 const seen=new Set<string>();
 for(const s of texts){
  for(const m of String(s||'').matchAll(/https?:\/\/[^\s<>"'）)】，。；]+/g)){
   const u=m[0].replace(/[.,;:!?]+$/,'');
   if(!/\/\/(127\.|localhost|172\.30\.)/.test(u))seen.add(u);
  }
 }
 return [...seen].slice(-MAX_LINKS);
}
const PREV_TURN_SQL="SELECT created FROM tasks WHERE (session_key=? OR session_key=?) AND id!=? AND created<? AND status='complete' AND mode!='distill' ORDER BY created DESC LIMIT 1";
// Unaddressed messages from anyone but this bot: by its own sender id (origin.selfId, set by the channel), and by the
// configured name for tasks recorded before origins carried the id.
const UNADDRESSED_SQL="SELECT 1 FROM chat_messages WHERE app_id=? AND chat_id=? AND addressed=0 AND sender_id!=? AND sender_name!=? AND created>? LIMIT 1";
const FULL_MESSAGES_WINDOW_MS=3*864e5; // 3 days
// extra: this message's own notes (who is asking and what that allows, relevant memories), placed just before the message.
export function buildPrompt(t:any,extra=''){
 if(t.mode==='distill')return t.prompt;
 extra=[extra,ownerWriteNote(t)].filter(Boolean).join('\n\n');
 const origin=JSON.parse(t.origin);
 // A CLI friend who is also on chat (cli_links): where to find them, so an answer or a heads-up can go there too.
 const chats=origin.cli?linkedChatIdentities(origin.cliUser):[];
 if(chats.length)extra=[extra,`【同一人在聊天里】这位命令行朋友也在：${chats.map((c:any)=>`${c.platform}（应用 ${c.app_id}）open_id ${c.sender_id}`).join('；')}。需要时可以在那里找到他/她。`].filter(Boolean).join('\n\n');
 const x=extra?extra+'\n\n':'';
 if(fromHook(origin))return hookPrompt(t,origin,extra);
 if(t.attempts>0&&!origin.chatId)return x+messageNotes.resume(t.prompt);
 if(!origin.chatId)return messageNotes.dashboard(linksIn(t.prompt))+x+t.prompt;
 // A continuing (or forked) session already saw the conversation up to its last finished turn.
 const base=String(t.session_key||'').split('~')[0];
 const prev:any=t.session_key?db.prepare(PREV_TURN_SQL).get(t.session_key,base,t.id,t.created):null;
 const ctx=chatContext(origin.appId,origin.chatId,t.created,origin.threadId,prev?.created||null);
 const quick=quietListen(t,origin,t.session_key||'')?messageNotes.quick():'';
 const listen=messageNotes.listen(origin);
 const who=origin.isOwner
  ?`${OWNER}本人`
  :origin.senderType==='app'
   ?`其他 agent「${origin.senderName||origin.senderId}」（代表其主人，不是本人）`
   :`成员「${origin.senderName||origin.senderId}」`;
 const ch=channelOf(origin.platform),app=ch?.appName||String(origin.platform||'');
 const place=origin.isPrivate?`${app}私聊`:`${app}群「${ctx.chatName||origin.chatId}」(${origin.chatId})`;
 const sib=t.attempts>0?[]:chatSiblings(t,origin);
 const parallel=sib.length?messageNotes.siblings(sib,goal,localTime,TZ_LABEL):'';
 const warm=t.attempts>0||sib.length?[]:warmSessions(t,origin);
 const others=warm.length?messageNotes.warm(warm,localTime):'';

 // What this QQ group actually delivers, from the data rather than from what earlier turns said (which may be stale).
 const fullMessages=!origin.isPrivate
  &&!!db.prepare(UNADDRESSED_SQL).get(origin.appId,origin.chatId,String(origin.selfId||''),AGENT,new Date(Date.now()-FULL_MESSAGES_WINDOW_MS).toISOString());

 // The QQ scene's Feishu tools are another company's connection (channels/feishu/tool.ts larkSpaceOf): name it, so the model doesn't search it for others.
 const lender=sceneLabel((getSetting('larkBorrow',{})||{})[origin.configSpace]||sceneOf(origin.configSpace)?.larkFrom||'');

 // The same person as a CLI friend (cli_links): named, so Herald connects this chat with their jobs and requests.
 const cliTwin=linkedCliAccount(origin);
 const whoLinked=cliTwin?`${who}（也是命令行朋友「${cliTwin.name}」，账号 ${cliTwin.id}；ta 在命令行里的请求和用量按这个账号查）`:who;
 return [
  messageNotes.source(place,whoLinked,origin),
  ...(ch?.notes?.(origin,{lender,fullMessages})||[]),
  listen,
  quick,
  parallel,
  others,
  messageNotes.permission(t.mode,origin),
  origin.implicit?'':woke(t)?messageNotes.wake():messageNotes.receipt(),
  ctx.thread?messageNotes.thread(ctx.thread):'',
  messageNotes.recent(origin,prev,ctx.recent),
  linksNote(ctx,t),
  origin.implicit?'':GROUND,
  t.attempts>0?messageNotes.attempt():'',
  attachmentNote(t),
  extra,
  messageNotes.message(origin,t.prompt),
 ].filter(Boolean).join('\n\n');
}
// A webhook's task (an outside agent's push, extensions.ts hooks): who sent it and what that allows, then the
// extension's prompt, which says how to answer (there is no chat to answer in).
function hookPrompt(t:any,origin:any,extra:string){
 const place=`外部推送（${origin.hook}）`;
 const who=`其他 agent「${origin.senderName||origin.senderId}」（代表其主人，不是本人）`;
 return [
  messageNotes.source(place,who,origin),
  messageNotes.permission(t.mode,origin),
  t.attempts>0?messageNotes.attempt():'',
  GROUND,
  extra,
  messageNotes.message(origin,t.prompt),
 ].filter(Boolean).join('\n\n');
}
function linksNote(ctx:any,t:any){
 const l=linksIn(ctx.recent,ctx.thread,t.prompt);
 return l.length?messageNotes.links(l):'';
}
// Only genuinely new messages are handed to siblings: a 补交 re-delivery or an overheard (implicit) event is not news,
// and forwarding it lets two short tasks re-deliver to each other forever.
export const isRedelivery=(t:any)=>String(t.prompt||'').startsWith('【补交】');
export function noticeSiblings(t:any,origin:any){
 if(origin.implicit||isRedelivery(t))return;
 const who=origin.isOwner?`${OWNER}本人`:origin.senderName||origin.senderId||'成员';
 for(const x of chatSiblings(t,origin)){
  db.prepare('INSERT INTO task_notices(task_id,from_task,text,created) VALUES(?,?,?,?)')
   .run(x.id,t.id,`【同一聊天的新消息】${who}：${String(t.prompt).slice(0,3000)}\n另一个分支（任务 ${t.id.slice(0,8)}）也收到了这条。若它是对你正在做的事的补充、更正、批准、回答或指示，按它调整并继续负责；与你无关就忽略。`,now());
 }
}
// A run that starts a conversation's session afresh (a new generation after a 30-minute gap, a long context or a
// sealed one; or another executor) gets a hand-over of what this conversation already settled: the last few answers
// of any generation (`-gN`) and branch (`~…`), and the tail of the latest request. Only answers that were delivered
// to this very chat: one forwarded to the owner because of what it read stays out of a session the chat can steer.
// Matching one generation only would leave many addressed messages starting blank.
const HANDOFF_SQL="SELECT id,title,prompt,result,updated FROM tasks t WHERE (session_key=? OR session_key LIKE ? OR session_key LIKE ?) AND id!=? AND status='complete' AND mode!='distill' AND result IS NOT NULL AND result!='' "
 +"AND (? OR coalesce(json_extract(origin,'$.test'),0)=0) AND updated>? "
 +"AND (? IS NULL OR EXISTS(SELECT 1 FROM outbox o WHERE o.task_id=t.id AND o.status='sent' AND json_extract(o.origin,'$.chatId')=?)) ORDER BY updated DESC LIMIT 8";
// A week and eight turns (was 3 days, 5): earlier detail is the model's to look up (task_history, memory).
const HANDOFF_DAYS=7;
export function handoff(t:any,_executor:string){
 const base=String(t.session_key||'').split('~')[0].replace(/-r\d+$/,'').replace(/-g\d+$/,''),o=JSON.parse(t.origin||'{}'),chat=o.chatId||null;
 const since=new Date(Date.now()-HANDOFF_DAYS*86400e3).toISOString();
 const prev=base?db.prepare(HANDOFF_SQL).all(base,base+'-%',base+'~%',t.id,o.test?1:0,since,chat,chat) as any[]:[];
 if(!prev.length)return '';
 const lines=prev.reverse().map((x:any,i:number,a:any[])=>handoffLine(x,i===a.length-1));
 return messageNotes.handoff(lines);
}
// One earlier answer with the tail of what was asked: the asker's own words (a correction, "按元，别说 quota") are what
// a new session most needs, and a title alone lost them (memory review 12-17). The answer is what was actually said,
// including messages sent before a "[静默]" result.
const REQUEST_TAIL=300;
const REQUEST_TAIL_LATEST=800;
const ANSWER_MAX=1500;
function handoffLine(x:any,latest:boolean){
 const when=localTime(x.updated).slice(5); // MM-DD HH:MM in the owner's time zone
 const asked=String(x.prompt).slice(-(latest?REQUEST_TAIL_LATEST:REQUEST_TAIL)).replace(/\n+/g,' ');
 return `- [${when}] 请求：${String(x.title).slice(0,80)}\n  请求原文（末尾）：${asked}\n  ${AGENT} 的答复：${spokenResult(x).replace(/\n+/g,' ').slice(0,ANSWER_MAX)}`;
}
// Model and effort per task: the task's role (work, qa, light = knowledge passes and overheard rounds, cli = a friend's
// CLI request, quiet = an overheard round in a chat where Herald isn't active) picks the harness's model for that role
// and the role's effort (server/harness.ts; the owner's settings, editable on the dashboard). A task that resumes a
// conversation whose prompt cache is still warm (last turn < 1 hour ago, same harness) keeps that turn's model:
// switching models would re-read the whole context without the cache. Effort does not affect the cache, so it always
// follows the task's role.
const CACHE_MS=60*60e3;
// Is Herald active in the chat this overheard message came from? Within the last 24 hours: a request
// to Herald (a task that wasn't an overheard round), an answer from Herald, or someone @-ing / replying to Herald there; or a
// conversation whose prompt cache is still warm on a regular model. Not active → the overheard round runs on the cheap
// 'quiet' model; active chats keep their model and cache.
const ACTIVE_MS=24*3600e3;
const RECENT_REQUEST_SQL="SELECT 1 FROM tasks WHERE id!=? AND json_extract(origin,'$.chatId')=? AND json_extract(origin,'$.implicit') IS NULL AND mode!='distill' AND (created>? OR status IN ('queued','running','scheduled','awaiting_approval')) LIMIT 1";
export function listenActive(t:any,origin:any,sessionKey:string){
 if(!origin?.chatId)return true;
 const since=new Date(Date.now()-ACTIVE_MS).toISOString();
 if(db.prepare(RECENT_REQUEST_SQL).get(t.id||'',origin.chatId,since))return true;
 if(db.prepare("SELECT 1 FROM outbox WHERE status='sent' AND json_extract(origin,'$.chatId')=? AND created>? LIMIT 1").get(origin.chatId,since))return true;
 if(db.prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND addressed=1 AND created>? LIMIT 1").get(origin.chatId,since))return true;
 const runs=getSetting('sessionRuns',{})||{},prev=runs[sessionKey]||runs[String(sessionKey).split('~')[0]];
 return !!(prev&&Date.now()-Date.parse(prev.at)<CACHE_MS&&regular(prev));
}
export const quietListen=(t:any,origin:any,sessionKey:string)=>!!origin?.implicit&&!origin.escalated&&!listenActive(t,origin,sessionKey);
/** A remembered turn that ran on a regular model (not the cheap quiet one); older records name only the model. */
const regular=(prev:any)=>!!prev.model&&(prev.role?prev.role!=='quiet':prev.model!==harnessModel(prev.harness||'claude-code','quiet'));
export function taskRole(t:any,origin:any,sessionKey:string):Role{
 if(quietListen(t,origin,sessionKey))return 'quiet';
 if(t.mode==='distill'||origin.implicit)return 'light';
 if(origin.cli&&!origin.test&&origin.cliUser!=='owner')return 'cli';
 return t.mode==='qa'?'qa':'work';
}
export function modelChoice(executor:string,t:any,origin:any,sessionKey:string,forkFrom:string|null){
 const role=taskRole(t,origin,sessionKey),base={model:harnessModel(executor,role,t.space_id),effort:roleEffort(role),role};
 if(role==='quiet')return base;
 const runs=getSetting('sessionRuns',{})||{},prev=runs[sessionKey]||(forkFrom?runs[forkFrom]:null)||runs[String(sessionKey).split('~')[0]];
 // A turn the cheap model took never pins the conversation to it, and a hand-over always gets the regular model.
 // Only the model is kept (a different model has its own cache); effort follows this task's role, since changing the
 // effort on a resumed session still reads from the cache.
 const keepModel=!origin?.escalated&&prev&&Date.now()-Date.parse(prev.at)<CACHE_MS&&(prev.harness||'claude-code')===executor&&regular(prev);
 return keepModel?{...base,model:prev.model}:base;
}
export function noteSessionRun(sessionKey:string,choice:any){
 const runs=getSetting('sessionRuns',{})||{},cut=Date.now()-2*CACHE_MS;
 for(const k of Object.keys(runs))if(Date.parse(runs[k].at)<cut)delete runs[k];
 runs[sessionKey]={...(runs[sessionKey]||{}),...choice,at:now()};
 setSetting('sessionRuns',runs);
}
// A task working in a chat must tell the asker it is on it. The rules say so, but a model can still work for many minutes
// in silence; after about a minute without any message from this task (and again after about eight), its next model call
// or Herald tool response carries a reminder to send a one-line receipt now: what it is doing and roughly when.
// Chats only: the CLI and the dashboard show progress themselves. Overheard messages and knowledge passes never.
const reminded=new Map<string,number>();
const FIRST_REMINDER_MINS=0.5,SECOND_REMINDER_MINS=8,MAX_REMINDED=500;
// A run after an earlier finished round (a scheduled wake, a timed retry): nobody waits on it, so no
// receipt and no reminder; it prepares quietly and delivers at the agreed time (send_message at).
const WOKE_SQL="SELECT 1 FROM checkpoints WHERE task_id=? AND kind='result' LIMIT 1";
export const woke=(t:any)=>!!t?.id&&!!db.prepare(WOKE_SQL).get(t.id);
export function receiptReminder(task:any):string|null{
 if(!task||task.mode==='distill'||task.status!=='running')return null;
 let o:any={};
 try{o=JSON.parse(task.origin||'{}');}catch{}
 if(!o.chatId||o.implicit||o.cli||woke(task))return null;
 if(db.prepare("SELECT 1 FROM outbox WHERE task_id=? AND kind='message'").get(task.id))return null;
 const start:any=db.prepare("SELECT MAX(created) at FROM checkpoints WHERE task_id=? AND kind='start'").get(task.id);
 const mins=(Date.now()-Date.parse(start?.at||task.updated))/60000;
 const level=mins>=SECOND_REMINDER_MINS?2:mins>=FIRST_REMINDER_MINS?1:0,done=reminded.get(task.id)||0;
 if(level<=done)return null;
 reminded.set(task.id,level);
 if(reminded.size>MAX_REMINDED)reminded.delete(reminded.keys().next().value as string);
 return messageNotes.receiptReminder(mins);
}
