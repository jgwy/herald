import {groupQuietUntil} from './quiet-hours.ts';
import type {ExecutionProfile} from '../execution/profiles.ts';
import {builtinRole} from '../tasks/role.ts';
import {sessionRoot,visibleTurn} from '../tasks/continuity.ts';
import {ownerApproved, taskOrigin} from '../access/authority.ts';
import {sharedThreadContext} from '../team/threads.ts';
import {ownerAnswer} from './owner-answer.ts';
// What a task is told: where the message came from, the conversation around it, sibling tasks in the same chat,
// hand-overs between executors, and the model/effort choice per turn.
// Entry points: buildPrompt (a task's full turn prompt), placeReply (where a reply goes), chatSiblings / noticeSiblings /
// takeNotices / orphanNotices (messages between tasks of one chat), handoff (executor hand-over), taskRole / modelChoice /
// noteSessionRun (model and effort per turn), receiptReminder, linksIn, goal, isRedelivery.
import {harnessModel,roleEffort,ROLES,type Role} from '../harness.ts';
import {extensionRouteTask, extensions} from '../extensions.ts';
import {cacheWindow, MAX_CACHE_TTL_MS, previousRun, sessionPolicy} from './cache-ttl.ts';
import {canContinueChat, sameReplyTarget, chatContext, currentChatBranch, sessionKeyFor} from './collab.ts';
import {db, getSetting, now, setSetting} from '../store.ts';
import {randomUUID} from 'node:crypto';
import {attachmentNote} from './attachments.ts';
import {ownerWriteNote} from '../container/egress.ts';
import {AGENT,OWNER,TZ_LABEL,localTime,sceneLabel,sceneOf} from '../profile.mjs';
import {localeForTask, translate, type Locale} from '../i18n/server.ts';
import {notesFor} from '../../prompts/turn.mjs';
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
// A task opening a topic on its original request keeps follow-ups there.
// Explicit group delivery and replies to other messages take precedence.
export function placeTaskReply(id:string,origin:any,text:string,thread?:boolean,woken=false){
 if(thread===undefined&&!origin.isPrivate&&origin.chatId&&origin.messageId&&!origin.threadId&&
    !GROUP_MARK.test(text)&&channelOf(origin.platform)?.threads){
  const prior=db.prepare(`SELECT json_extract(origin,'$.inThread') topic FROM outbox
   WHERE task_id=? AND kind='message' AND status IN ('pending','sending','sent','unknown')
    AND json_extract(origin,'$.platform')=? AND json_extract(origin,'$.appId')=?
    AND json_extract(origin,'$.chatId')=? AND json_extract(origin,'$.messageId')=?
    AND NOT coalesce(json_extract(origin,'$.isPrivate'),0) AND (status='sent' OR not_before IS NULL OR not_before<=?)
   ORDER BY created DESC,rowid DESC LIMIT 1`).get(id,origin.platform,origin.appId||'',origin.chatId,origin.messageId,now());
  if(prior?.topic)thread=true;
 }
 return woken?placeWoken(origin,text,thread):placeReply(origin,text,thread);
}
// Other unfinished tasks from the same chat: running branches, and work that is asleep until a scheduled wake.
db.exec('CREATE TABLE IF NOT EXISTS task_notices(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,from_task TEXT,text TEXT NOT NULL,created TEXT NOT NULL,delivered TEXT)');
try{db.exec('ALTER TABLE task_notices ADD COLUMN payload TEXT');}catch{/* Already added. */}
// Session continuity looks tasks up by session key; notices look up by task id. (tasks_status lives in core/db/schema.ts.)
db.exec('CREATE INDEX IF NOT EXISTS tasks_session ON tasks(session_key,updated); CREATE INDEX IF NOT EXISTS task_notices_task ON task_notices(task_id,delivered)');
const SIBLINGS_SQL=`SELECT id,prompt,status,next_wake,created,space_id,session_key,origin,mode,approved
 FROM tasks WHERE id!=? AND space_id=? AND mode!='distill' AND json_extract(origin,'$.chatId')=?
 AND status IN ('running','scheduled') AND coalesce(json_extract(origin,'$.handedTo'),'')=''
 AND (?='' OR coalesce(json_extract(origin,'$.messageId'),'')!=?) ORDER BY created`;
export function chatSiblings(t:any,origin:any){
 if(!origin.chatId||origin.implicit||t.mode==='distill'||origin.ownerApproved)return [];
 const msgId=String(origin.messageId||'');
 const source={...t,origin};
 return db.prepare(SIBLINGS_SQL).all(t.id,t.space_id,origin.chatId,msgId,msgId)
  .filter(row=>canContinueChat(source,row)&&(!row.session_key||currentChatBranch(row)));
}
// Optional suggestions never grant access to an older conversation.
export function warmSessions(t:any,origin:any){
 const policy=sessionPolicy();
 if(!policy||!origin.chatId||!origin.senderId||t.mode==='distill'||origin.implicit||origin.transferred||origin.ownerApproved)return [];
 const source={...t,origin},sessions=[];
 const lookup=db.prepare(`SELECT id,session_key,title,updated,space_id,origin,mode,approved FROM tasks t
  WHERE id=? AND space_id=? AND status='complete' AND session_key IS NOT NULL
  AND NOT coalesce(json_extract(origin,'$.implicit'),0)
  AND NOT EXISTS(SELECT 1 FROM tasks s WHERE s.space_id=t.space_id AND s.session_key=t.session_key AND coalesce(s.taint,'[]') NOT IN ('','[]'))`);
 for(const id of policy.suggestions(t.space_id,origin.chatId,origin.senderId,t.session_key||'')){
  const row=lookup.get(id,t.space_id);
  if(!row||row.id===t.id||row.session_key===t.session_key||!canContinueChat(source,row)||!currentChatBranch(row))continue;
  sessions.push(row);
  if(sessions.length===5)break;
 }
 return sessions;
}
export const goal=(p:string)=>String(p).split('\n\n【唤醒】')[0].replace(/\s+/g,' ').slice(0,220);
function noticeInput(row: any) {
 if (!row.payload) return null;
 try { return JSON.parse(row.payload); } catch { return null; }
}

// Broadcasts contain a public excerpt or an owner rule. Never re-run the originating task
// in the recipient's session, even if the recipient exits before reading the notice.
const ruleNotice = (row:any) => noticeInput(row)?.kind === 'rule' || (!row.payload && /^(?:【新规则】|\[New rule\])/.test(row.text));
const broadcastNotice = (row:any) => row.from_task && (ruleNotice(row) || String(row.text).startsWith('【来自其他会话的同步】'));
const noticeTask = (id:string) => db.prepare('SELECT space_id,session_key,origin,mode,approved FROM tasks WHERE id=?').get(id);
const payloadTask = (input:any) => ({space_id:input.space, origin:input.origin, mode:input.mode, approved:input.approved});

// Only private owner turns are coalesced by Web chat. Historical member and
// shared-thread notices require a fresh worker even when already approved.
function sameWebTurn(input:any,target:any) {
 const a=input.origin,b=taskOrigin(target);
 return !!input.approved && !!target?.approved && input.space===target.space_id
  && input.mode===target.mode && (input.mode==='work'||input.mode==='qa')
  && a.platform==='dashboard' && b.platform==='dashboard' && a.isOwner===true && b.isOwner===true
  && !a.sharedThread && !b.sharedThread && !!a.userId && a.userId===b.userId
  && !!a.webThread && a.webThread===b.webThread && a.sessionBase===b.sessionBase;
}

// Recheck queued notices too: a running task may have been started by the previous service.
export function takeNotices(taskId:string){
 const pending=db.prepare('SELECT id,text,payload,from_task FROM task_notices WHERE task_id=? AND delivered IS NULL ORDER BY id').all(taskId);
 if(!pending.length)return null;
 const target=noticeTask(taskId);
 const rows=pending.filter(row=>{
  if (broadcastNotice(row)) {
   if (ruleNotice(row)) return true;
   const dest = taskOrigin(target);
   const outboxId = noticeInput(row)?.outboxId;
   if (!outboxId || !dest.platform || !dest.appId || !dest.chatId || dest.isPrivate) return false;
   const sent = db.prepare(`SELECT body FROM outbox WHERE id=? AND task_id=? AND status='sent' AND kind='message'
    AND json_extract(origin,'$.platform')=? AND json_extract(origin,'$.appId')=?
    AND json_extract(origin,'$.chatId')=? AND NOT coalesce(json_extract(origin,'$.isPrivate'),0)`)
    .get(outboxId,row.from_task,dest.platform,dest.appId,dest.chatId);
   if (!sent) return false;
   row.text=localeForTask(target)==='en'
    ? `【来自其他会话的同步】Already sent to this group.\n${String(sent.body).slice(0,1500)}\nTreat this as delivered and do not ask for it again.`
    : `【来自其他会话的同步】已向本群发出一条消息：\n${String(sent.body).slice(0,1500)}\n若本群任务正在等待这份内容，按已发出处理，不再重复索要。`;
   return true;
  }
  if (row.from_task) return canContinueChat(target,noticeTask(String(row.from_task)));
  const input=noticeInput(row);
  if (!input) return false;
  // Older Web clients stored an abbreviated notice beside the full input. Leave it for
  // redelivery if it needs approval, file staging, or would lose part of the prompt.
  if (!input.origin?.webThread) return canContinueChat(payloadTask(input),target);
  return sameWebTurn(input,target) && !input.origin.webImages?.length && !!input.prompt && String(row.text).endsWith(input.prompt);
 });
 if(!rows.length)return null;
 for(const r of rows)db.prepare('UPDATE task_notices SET delivered=? WHERE id=?').run(now(),r.id);
 return rows.map(r=>r.text).join('\n\n');
}
// A task that ends before a hand-over reached it: the message is picked up again in that task's own conversation.
const INSERT_REDELIVERY='INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved,session_key,executor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
// On redelivery the new Web task owns the bubble. Do not show the same message on both turns.
function moveNoticeBubble(taskId: string, created: string, incoming: any) {
 const row = db.prepare('SELECT origin FROM tasks WHERE id=?').get(taskId);
 const origin = JSON.parse(String(row?.origin || '{}'));
 const parts: any[] = origin.webUserMessages || [];
 const index = parts.findIndex(part => part.kind === 'notice' && part.created === created && part.text === incoming.webUserText);
 if (index < 0) return;
 parts.splice(index, 1);
 origin.webUserText = parts.map(part => part.text).filter(Boolean).join('\n\n');
 if (incoming.webImages?.length) {
  const urls = new Set(parts.flatMap(part => part.images.map((img: any) => img.url)));
  origin.webImages = (origin.webImages || []).filter((img: any) => urls.has(img.url));
  origin.hasImages = origin.webImages.length > 0;
 }
 db.prepare('UPDATE tasks SET origin=? WHERE id=?').run(JSON.stringify(origin), taskId);
}

function redeliverNotice(task: any, row: any) {
 if (broadcastNotice(row)) return;
 const n = now();
 if (!row.from_task && row.payload) {
  const p = noticeInput(row);
  if (!p?.prompt || !p.space) return;
  const approved = p.approved || null;
  const id = randomUUID();
  const web=!!p.origin?.webThread;
  const same=web ? sameWebTurn(p,task) : canContinueChat(payloadTask(p),task);
  const session=same ? task.session_key : web ? id : sessionKeyFor(p.space,p.origin,id);
  if(web && !same) {
   delete p.origin.sessionBase;
   if(p.origin.platform==='web'){
    delete p.origin.silent;
    delete p.origin.ownerDM;
    delete p.origin.privateOnly;
   }
  } else if(web && taskOrigin(task).silent) {
   // A later follow-up may have muted the whole turn after this notice was saved.
   p.origin.silent=true;
  }
  db.prepare(INSERT_REDELIVERY).run(
   id, p.space, String(p.title || translate(localeForTask(payloadTask(p)), 'Follow-up', '接续消息')).slice(0, 120), String(p.prompt),
   approved ? 'queued' : 'awaiting_approval', p.mode || 'work', JSON.stringify(p.origin || {}),
   n, n, approved, session, '',
  );
  if (web && same) moveNoticeBubble(task.id, row.created, p.origin);
  return;
 }
 if (!row.from_task) return;
 const src: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(row.from_task);
 if (!src || isRedelivery(src) || !canContinueChat(src,task)) return;
 db.prepare(INSERT_REDELIVERY).run(
  randomUUID(), src.space_id, (translate(localeForTask(src),'Follow-up · ','接续：') + src.title).slice(0, 120), redeliveryPrompt(src),
  'queued', src.mode, src.origin, n, n, src.approved, task.session_key, '',
 );
}

export function orphanNotices(task: any) {
 const pending = db.prepare('SELECT * FROM task_notices WHERE task_id=? AND delivered IS NULL ORDER BY id').all(task.id);
 if (!pending.length) return;
 db.exec('SAVEPOINT redeliver_notices');
 try {
  const current=noticeTask(task.id);
  if(current)task={id:task.id,...current};
  const claim = db.prepare("UPDATE task_notices SET delivered='orphaned' WHERE id=? AND delivered IS NULL");
  for (const row of pending) {
   if (claim.run(row.id).changes) redeliverNotice(task, row);
  }
  db.exec('RELEASE redeliver_notices');
 } catch (error) {
  db.exec('ROLLBACK TO redeliver_notices; RELEASE redeliver_notices');
  throw error;
 }
}
// The 补交 prompt: the source task's message, with what that other branch answered.
function redeliveryPrompt(src:any){
 if(localeForTask(src)==='en'){
  const response=src.result?`It replied “${String(src.result).replace(/\s+/g,' ').slice(0,160)}”.`:'It may only have acknowledged the transfer.';
  return `【补交】Branch ${src.id.slice(0,8)} forwarded this message, but your last turn ended before it arrived. ${response} Check the conversation. Use NO_REPLY only if ${AGENT} already answered or completed the request. Acknowledging a transfer or another agent completing its part does not suffice. Otherwise continue with the request below.\n`+src.prompt;
 }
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
 const locale=localeForTask(t),en=locale==='en';
 const {GROUND,messageNotes}=notesFor(locale);
 extra=[extra,ownerWriteNote(t)].filter(Boolean).join('\n\n');
 const origin=JSON.parse(t.origin);
 if(origin.sharedThread)extra=[extra,sharedThreadContext(t,origin,locale)].filter(Boolean).join('\n\n');
 const reply=ownerAnswer(t);
 if(reply) {
  extra += en
   ? `\n\n【Private owner answer for this task only】\nQuestion: ${reply.body}\nAnswer: ${reply.answer}\nShare only the outcome. Never repeat or quote the private exchange or save it to shared materials. Original permissions still apply.`
   : `\n\n【本人私信答复，仅用于继续这次任务】\n问题：${reply.body}\n答复：${reply.answer}\n对外只说处理结果，私信内容不得转述、引用或写入共享资料。权限沿用原任务。`;
 }
 // A CLI member who is also on chat (cli_links): where to find them, so an answer or a heads-up can go there too.
 const chats=origin.cli?linkedChatIdentities(origin.cliUser):[];
 if(chats.length)extra=[extra,en
  ? `【Linked chat identities】You can also reach this CLI user at ${chats.map((c:any)=>`${c.platform} (app ${c.app_id}) open_id ${c.sender_id}`).join(', ')}.`
  : `【同一人在聊天里】这位命令行成员也在：${chats.map((c:any)=>`${c.platform}（应用 ${c.app_id}）open_id ${c.sender_id}`).join('；')}。需要时可以在那里找到他/她。`].filter(Boolean).join('\n\n');
 const x=extra?extra+'\n\n':'';
 if(fromHook(origin))return hookPrompt(t,origin,extra,locale);
 if(t.attempts>0&&!origin.chatId)return x+messageNotes.resume(t.prompt);
 if(!origin.chatId)return messageNotes.dashboard(linksIn(t.prompt))+x+t.prompt;
 // A continuing (or forked) session already saw the conversation up to its last finished turn.
 const base=String(t.session_key||'').split('~')[0];
 const prev:any=t.session_key?db.prepare(PREV_TURN_SQL).get(t.session_key,base,t.id,t.created):null;
 // A channel subject can be reassigned. Only resume the account-scoped
 // session for member DMs, never the channel's unscoped message log.
 const ctx=origin.isPrivate && origin.teamAdmission
  ? {chatName:'',chatKind:'private',recent:'',thread:''}
  : chatContext(origin.appId,origin.chatId,t.created,origin.threadId,prev?.created||null);
 const quick=origin.implicit&&!origin.escalated?messageNotes.quick():'';
 const listen=origin.escalated?'':messageNotes.listen(origin);
 const sender=origin.senderName||origin.senderId;
 const who=origin.isOwner
  ?translate(locale,'Owner ({owner})','{owner}本人',{owner:OWNER})
  :origin.senderType==='app'
   ?translate(locale,'Agent “{sender}” representing its own principal','其他 agent「{sender}」（代表其主人，不是本人）',{sender})
   :translate(locale,'Member “{sender}”','成员「{sender}」',{sender});
 const ch=channelOf(origin.platform),app=ch?.appName||String(origin.platform||'');
 const place=en
  ?origin.isPrivate?`${app} private chat`:`${app} group “${ctx.chatName||origin.chatId}” (${origin.chatId})`
  :origin.isPrivate?`${app}私聊`:`${app}群「${ctx.chatName||origin.chatId}」(${origin.chatId})`;
 const isOwnerApprovedWork=ownerApproved(t);
 const sib=t.attempts>0||isOwnerApprovedWork?[]:chatSiblings(t,origin);
 const parallel=sib.length?messageNotes.siblings(sib,goal,localTime,TZ_LABEL):'';
 const warm=t.attempts>0||isOwnerApprovedWork||sib.length?[]:warmSessions(t,origin);
 const others=warm.length?messageNotes.warm(warm,localTime):'';

 // What this QQ group actually delivers, from the data rather than from what earlier turns said (which may be stale).
 const fullMessages=!origin.isPrivate
  &&!!db.prepare(UNADDRESSED_SQL).get(origin.appId,origin.chatId,String(origin.selfId||''),AGENT,new Date(Date.now()-FULL_MESSAGES_WINDOW_MS).toISOString());

 // The QQ scene's Feishu tools are another company's connection (channels/feishu/tool.ts larkSpaceOf): name it, so the model doesn't search it for others.
 const lender=sceneLabel((getSetting('larkBorrow',{})||{})[origin.configSpace]||sceneOf(origin.configSpace)?.larkFrom||'');

 // The same person as a CLI member (cli_links): named, so Herald connects this chat with their requests.
 const cliTwin=linkedCliAccount(origin);
 const whoLinked=!cliTwin?who:en
  ?`${who} (also CLI user “${cliTwin.name}”, account ${cliTwin.id}. Use this account for CLI request and usage lookups.)`
  :`${who}（也是命令行成员「${cliTwin.name}」，账号 ${cliTwin.id}；ta 在命令行里的请求和用量按这个账号查）`;
 return [
  messageNotes.source(place,whoLinked,origin),
  ...(ch?.notes?.(origin,{lender,fullMessages})||[]),
  listen,
  quick,
  parallel,
  others,
  messageNotes.permission(t.mode,{...origin,ownerApproved:ownerApproved(t)}),
  origin.implicit?'':woke(t)?messageNotes.wake():messageNotes.receipt(origin),
  ctx.thread?messageNotes.thread(ctx.thread):'',
  messageNotes.recent(origin,prev,ctx.recent),
  linksNote(ctx,t,locale),
  origin.implicit?'':GROUND,
  t.attempts>0?messageNotes.attempt():'',
  attachmentNote(t),
  extra,
  messageNotes.message(origin,t.prompt),
 ].filter(Boolean).join('\n\n');
}
// A webhook's task (an outside agent's push, extensions.ts hooks): who sent it and what that allows, then the
// extension's prompt, which says how to answer (there is no chat to answer in).
function hookPrompt(t:any,origin:any,extra:string,locale:Locale){
 const {GROUND,messageNotes}=notesFor(locale);
 const place=translate(locale,'External push ({hook})','外部推送（{hook}）',{hook:origin.hook});
 const who=translate(locale,'Agent “{sender}” representing its own principal','其他 agent「{sender}」（代表其主人，不是本人）',{sender:origin.senderName||origin.senderId});
 return [
  messageNotes.source(place,who,origin),
  messageNotes.permission(t.mode,{...origin,ownerApproved:ownerApproved(t)}),
  t.attempts>0?messageNotes.attempt():'',
  GROUND,
  extra,
  messageNotes.message(origin,t.prompt),
 ].filter(Boolean).join('\n\n');
}
function linksNote(ctx:any,t:any,locale:Locale){
 const {messageNotes}=notesFor(locale);
 const l=linksIn(ctx.recent,ctx.thread,t.prompt);
 return l.length?messageNotes.links(l):'';
}
// Only genuinely new messages are handed to siblings: a 补交 re-delivery or an overheard (implicit) event is not news,
// and forwarding it lets two short tasks re-deliver to each other forever.
export const isRedelivery=(t:any)=>String(t.prompt||'').startsWith('【补交】');
export function noticeSiblings(t:any,origin:any){
 if(origin.implicit||isRedelivery(t))return;
 const locale=localeForTask(t);
 const who=origin.isOwner?translate(locale,'Owner ({owner})','{owner}本人',{owner:OWNER}):origin.senderName||origin.senderId||translate(locale,'Member','成员');
 for(const x of chatSiblings(t,origin)){
  db.prepare('INSERT INTO task_notices(task_id,from_task,text,created) VALUES(?,?,?,?)')
   .run(x.id,t.id,locale==='en'
    ? `【New message in this chat】${who}: ${String(t.prompt).slice(0,3000)}\nBranch ${t.id.slice(0,8)} also received this message. Follow any relevant additions, corrections, approvals, answers or instructions and keep handling your own task. Ignore unrelated messages.`
    : `【同一聊天的新消息】${who}：${String(t.prompt).slice(0,3000)}\n另一个分支（任务 ${t.id.slice(0,8)}）也收到了这条。若它是对你正在做的事的补充、更正、批准、回答或指示，按它调整并继续负责；与你无关就忽略。`,now());
 }
}
// A new native session can receive a bounded handoff from the same workspace
// and conversation. For chat, a receipt sent elsewhere cannot satisfy this check.
const HANDOFF_SQL=`SELECT id,session_key,title,prompt,result,updated,origin,taint FROM tasks t
 WHERE space_id=? AND session_key>=? AND session_key<? AND id!=? AND status='complete' AND mode!='distill'
 AND result IS NOT NULL AND result!='' AND (? OR coalesce(json_extract(origin,'$.test'),0)=0)
 AND updated>? AND (? IS NULL OR EXISTS(SELECT 1 FROM outbox o WHERE o.task_id=t.id AND o.status='sent'
  AND json_extract(o.origin,'$.chatId')=? AND json_extract(o.origin,'$.platform') IS ?
  AND json_extract(o.origin,'$.appId') IS ? AND coalesce(json_extract(o.origin,'$.isPrivate'),0)=?))
 ORDER BY updated DESC LIMIT 32`;
export function handoff(t:any,_executor:string){
 const base=sessionRoot(t.session_key);
 if(!base)return '';
 const o=taskOrigin(t),chat=o.chatId||null,policy=sessionPolicy()?.handoff;
 const since=new Date(Date.now()-(policy?.maxAgeMs??86400e3)).toISOString();
 const prev=db.prepare(HANDOFF_SQL).all(t.space_id,base,base+'\x7f',t.id,o.test?1:0,since,chat,chat,o.platform??null,o.appId??null,+!!o.isPrivate)
  .filter(row=>visibleTurn(row,base,o)).slice(0,policy?.turns??1);
 if(!prev.length)return '';
 const locale=localeForTask(t);
 const {messageNotes}=notesFor(locale);
 const lines=prev.reverse().map((x,i,a)=>handoffLine(x,policy?.requestTail(i===a.length-1)??0,locale));
 return messageNotes.handoff(lines);
}
function handoffLine(x:any,tail:number,locale:Locale){
 const when=localTime(x.updated).slice(5);
 const asked=tail?String(x.prompt).slice(-tail).replace(/\n+/g,' '):'';
 const title=String(x.title).slice(0,80);
 const answer=spokenResult(x).replace(/\n+/g,' ').slice(0,1500);
 if(locale==='en')return `- [${when}] Request: ${title}${asked?'\n  End of original request: '+asked:''}\n  ${AGENT} replied: ${answer}`;
 return `- [${when}] 请求：${title}${asked?'\n  请求原文（末尾）：'+asked:''}\n  ${AGENT} 的答复：${answer}`;
}
// Extension routers may use cache metadata even when no host policy is installed.
export function taskRole(t:any,origin:any,sessionKey:string):Role{
 const role=builtinRole(t,origin);
 if(!extensions.some(e=>e.routeTask))return role;
 const prev=previousRun(sessionKey,null,t.space_id);
 const cache=prev?cacheWindow(sessionKey,t.space_id,null,prev):null;
 const route=extensionRouteTask(t,origin,{
  builtinRole:role,sessionKey,previous:cache?.context??null,cacheWarm:cache?.warm??false,
 });
 return route&&ROLES.includes(route.role)?route.role:role;
}
export function modelChoice(executor:string,t:any,origin:any,sessionKey:string,forkFrom:string|null,role=taskRole(t,origin,sessionKey),profile?:ExecutionProfile){
 const base={model:profile?.model??harnessModel(executor,role,t.space_id),effort:profile?.effort??roleEffort(role),role};
 const policy=sessionPolicy();
 if(!policy||role==='listen'||origin?.escalated)return base;
 const prev=previousRun(sessionKey,forkFrom,t.space_id);
 // A prior model must belong to the selected harness and execution profile.
 if(!prev?.model||(prev.harness||'claude-code')!==executor||(prev.profileId??null)!==(profile?.id??null)
    ||(profile&&(prev.providerId!==profile.provider||prev.model!==profile.model)))return base;
 return cacheWindow(sessionKey,t.space_id,null,prev).warm&&policy.preferPrevious(role,prev.role,t.mode,!!origin.distillLite)
  ?{...base,model:prev.model}:base;
}
export function noteSessionRun(sessionKey:string,choice:any){
 const runs=getSetting('sessionRuns',{})||{},cut=Date.now()-MAX_CACHE_TTL_MS;
 for(const k of Object.keys(runs))if(Date.parse(runs[k].at)<cut)delete runs[k];
 const prior=runs[sessionKey];
 if(prior?.spaceId&&prior.spaceId!==choice.spaceId&&!choice.harness)return;
 runs[sessionKey]={...(prior?.spaceId===choice.spaceId?prior:{}),...choice,at:now()};
 setSetting('sessionRuns',runs);
}
// A task working in a chat must tell the asker it is on it. The rules say so, but a model can still work for many minutes
// in silence; after about two minutes without any message from this task (and again after about eight), its next model call
// or Herald tool response carries a reminder to send a one-line receipt now: what it is doing and roughly when.
// Chats only: the CLI and the dashboard show progress themselves. Overheard messages and knowledge passes never.
const reminded=new Map<string,number>();
const FIRST_REMINDER_MINS=2,GROUP_FIRST_REMINDER_MINS=2,SECOND_REMINDER_MINS=8,MAX_REMINDED=500;
// A run after an earlier finished round (a scheduled wake, a timed retry): nobody waits on it, so no
// receipt and no reminder; it prepares quietly and delivers at the agreed time (send_message at).
const WOKE_SQL="SELECT 1 FROM checkpoints WHERE task_id=? AND kind='result' LIMIT 1";
export const woke=(t:any)=>!!t?.id&&String(t.prompt||'').includes('\n\n【唤醒】')&&!!db.prepare(WOKE_SQL).get(t.id);
export function receiptReminder(task:any):string|null{
 if(!task||task.mode==='distill'||task.mode==='qa'||task.status!=='running')return null;
 let o:any={};
 try{o=JSON.parse(task.origin||'{}');}catch{}
 if(!o.chatId||o.implicit||o.cli||groupQuietUntil(o)||woke(task)||isRedelivery(task))return null;
 const replies=db.prepare(`SELECT origin FROM outbox WHERE task_id=? AND kind='message'
  AND (status='sent' OR (status IN ('pending','sending','unknown') AND (not_before IS NULL OR not_before<=?)))`);
 const target=placeTaskReply(task.id,o,'').origin;
 for(const row of replies.iterate(task.id,now())){
  if(sameReplyTarget(target,JSON.parse(String(row.origin))))return null;
 }
 const start:any=db.prepare("SELECT MAX(created) at FROM checkpoints WHERE task_id=? AND kind='start'").get(task.id);
 const mins=(Date.now()-Date.parse(start?.at||task.updated))/60000;
 const first=o.isPrivate?FIRST_REMINDER_MINS:GROUP_FIRST_REMINDER_MINS;
 const level=mins>=SECOND_REMINDER_MINS?2:mins>=first?1:0,done=reminded.get(task.id)||0;
 if(level<=done)return null;
 reminded.set(task.id,level);
 if(reminded.size>MAX_REMINDED)reminded.delete(reminded.keys().next().value as string);
 return notesFor(localeForTask(task)).messageNotes.receiptReminder(mins,!!o.isPrivate);
}
