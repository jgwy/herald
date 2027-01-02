import {placeTaskReply} from '../conversation.ts';
import {groupQuietUntil} from '../quiet-hours.ts';
import {t as tr, getLocale, localeForOrigin, translate, withLocale} from '../../i18n/server.ts';
import {chatAdmission} from '../../team/policy.ts';
// Inbound message routing pipeline: hooks, small-talk filter, approvals/questions, slash commands, and task dispatch.
import {db, event, now, collabSettings} from '../../store.ts';
import {IS_TEAM, OWNER} from '../../profile.mjs';
import {
 record, chatContext, enqueue, ownerCommand, decide, approvalWords, rejectWords, agentBudgetOk, isIgnoredSender, sessionBase, trivialKind, canContinueChat,
 markHandled, currentChatBranch, type Inbound,
} from '../collab.ts';
import {taskCreate, createAnswerTurn} from '../../tasks/scheduler.ts';
import {announceRequest, answerQuestion, startGranted} from '../../broker/desk.ts';
import {decideApproval} from '../../access/approvals.ts';
import {choiceKinds} from '../choices.ts';
import {inboundBefore, inboundCommand} from '../../extensions.ts';
import {globalGroupAllowed, isSupervisor} from '../../access/index.ts';
import {APPROVAL_CODE, APPROVAL_QUOTED, isEmergencyStopCommand, stripLeadingMention} from '../owner-commands.ts';
import type {Channel, Received} from '../../channel.ts';
import {
 ambientCollect, archiveMessage, budgetDrop, burstCollect, cancelPendingInbound, decideHere, nudged, quietRefusal,
 shouldBypassTrivialAck, type BurstItem,
} from './admission.ts';

const AFFIRMATIVE = /^(批准|同意|通过|可以|好|ok|approve|approved|yes)$/i;
const TASK_PREFIX = /^\/(?:任务|task)\s+/i;

// Answer a standalone progress check without starting a second model run.
// Use only the requester's current conversation. Never quote tool inputs or logs.
const STATUS_ONLY=/^(?:\/进度|\/progress|好了吗|做好了吗|做完了吗|完成了吗|还在跑吗|进度如何|现在什么进度|到哪一步了|any updates?|is it done|still working)[?？!！。.…\s]*$/i;
function checkProgress(space:string,origin:any,command:string,quoted?:string){
 const text=command.replace(/<at[^>]*>[^<]*<\/at>/g,'').replace(/^@\S+\s+/,'').trim();
 if(!STATUS_ONLY.test(text)||!origin.senderId)return false;
 const rows=db.prepare(`SELECT id,status,origin,created,run_started FROM tasks
  WHERE space_id=? AND status IN ('running','queued','awaiting_approval') AND mode!='distill'
   AND json_extract(origin,'$.platform')=? AND json_extract(origin,'$.appId')=?
   AND json_extract(origin,'$.chatId')=? AND json_extract(origin,'$.senderId')=?
   AND (coalesce(json_extract(origin,'$.threadId'),'')=? OR
    (json_extract(origin,'$.threadId') IS NULL AND EXISTS(
     SELECT 1 FROM outbox o JOIN chat_messages m ON m.message_id=o.platform_message_id
      WHERE o.task_id=tasks.id AND o.status='sent' AND json_extract(o.origin,'$.inThread')=1
       AND json_extract(o.origin,'$.appId')=m.app_id AND json_extract(o.origin,'$.chatId')=m.chat_id
       AND m.app_id=? AND m.chat_id=? AND m.thread_id=? AND m.sender_id=?)))
   AND (? IS NULL OR id=?) AND NOT coalesce(json_extract(origin,'$.implicit'),0)
   AND NOT coalesce(json_extract(origin,'$.background'),0)
  LIMIT 2`).all(space,origin.platform,origin.appId,origin.chatId,origin.senderId,origin.threadId||'',
    origin.appId,origin.chatId,origin.threadId||null,origin.selfId??null,quoted??null,quoted??null);
 if(rows.length!==1)return false;
 const row=rows[0],prior=JSON.parse(String(row.origin));
 if(prior.teamUserId!==origin.teamUserId||!!prior.isPrivate!==!!origin.isPrivate||
    !!prior.isOwner!==!!origin.isOwner||!!prior.globalGroup!==!!origin.globalGroup||
    prior.ownerAnswerId||prior.connectionGrantId||prior.test||prior.senderType==='app')return false;
 if(groupQuietUntil(origin))return true;
 const id=String(row.id);
 const queued=row.status==='queued';
 const age=Math.max(0,Math.floor((Date.now()-Date.parse(String(queued?row.created:row.run_started||row.created)))/1000));
 const elapsed=age>=60?tr('{n} min','{n} 分钟',{n:Math.floor(age/60)}):tr('{n} sec','{n} 秒',{n:age});
 const pending=row.status==='awaiting_approval'||db.prepare("SELECT 1 FROM op_approvals WHERE task_id=? AND status='pending' LIMIT 1").get(id);
 const body=pending?tr('Waiting for approval. No need to resubmit.','正在等审批，暂时不用重复提交。')
  :queued?tr('Queued for {elapsed}. No need to resubmit.','已排队 {elapsed}，不用重复提交。',{elapsed})
  :tr('This run started {elapsed} ago. No final result yet.','本轮已运行 {elapsed}，还没有最终结果。',{elapsed});
 const placed=placeTaskReply(id,prior,body);
 enqueue({...origin,...(!origin.threadId&&placed.origin.inThread?{messageId:prior.messageId,inThread:true}:{})},body,{kind:'progress',taskId:id});
 return true;
}

/** One received message of `channel` for the scene `configSpace` (whose bot config is `config`). */
export async function receive(channel: Channel, configSpace: string, config: any, m: Inbound, x: Received) {
 const c = config;
 const react=(emoji?:string)=>{
  if (!groupQuietUntil(m)) void channel.react?.(c,m.messageId,emoji);
 };
 if (!m.messageId || !m.chatId) return;
 const recorded = record(configSpace, c.appId, m, x.self, c.ownerId || '');
 const {row, fresh, implicitThread} = recorded;
 let {repliedTo} = recorded;
 x.recorded?.(row, fresh);
 // A persisted card tap may already have been recorded when the server stopped. Only resume the same
 // unanswered private reply. Resolve the quote again so question and approval rules stay in force.
 if (!fresh && x.durableReply && m.isPrivate && m.replyTo && !row.handled && !row.task_id &&
     row.space_id === configSpace && row.chat_id === m.chatId && row.sender_id === m.senderId && row.reply_to === m.replyTo) {
  repliedTo = db.prepare(`SELECT * FROM outbox WHERE id=? AND platform_message_id=? AND status='sent'
    AND json_extract(origin,'$.appId')=? AND (json_extract(origin,'$.chatId')=? OR
    (json_extract(origin,'$.ownerDM')=1 AND json_extract(origin,'$.openId')=?))`)
    .get(x.durableReply, m.replyTo, c.appId, m.chatId, m.senderId);
  if (db.prepare("SELECT 1 FROM tasks WHERE json_extract(origin,'$.cardTap')=? LIMIT 1").get(x.durableReply)) return;
 }
 const ambient = fresh && !m.backfill && !row.addressed && !row.implicit && !m.isPrivate && !m.system && m.senderId !== x.self;
 if (!fresh && !repliedTo) return;
 const implicit = !row.addressed, isOwner = !!c.ownerId && m.senderId === c.ownerId;
 if (!isOwner && m.senderId !== x.self && isIgnoredSender(m.senderId)) {
  markHandled(row.id, 'ignored');
  return;
 }
 if (channel.admit && !isOwner && m.senderId !== x.self && !channel.admit(c, m.senderId, m)) {
  markHandled(row.id, 'denied');
  if (!ambient) event('collab', translate(localeForOrigin({configSpace},configSpace),'{channel} ignored a message from an unauthorized sender ({id}…).','{channel}里有未授权的用户发来消息（{id}…），没有回复',{channel:channel.label,id:m.senderId.slice(0,8)}),configSpace);
  return;
 }
 // Control-plane emergency stop: owner can send bare /stop (/停, /急停, /停止) in any DM or group without @-mention,
 // bypassing quiet hours, ambient batching, extension hooks, and burst debounce for sub-100ms cutoff.
 if (fresh && !m.backfill && !m.system && isOwner && m.senderType !== 'app' && isEmergencyStopCommand(m.text)) {
  if (!m.isPrivate && m.mentions.length && !m.mentions.includes(x.self)) {
   markHandled(row.id, 'ignored');
   return;
  }
  const privateEntry = isSupervisor(configSpace, channel.id, c.appId) && m.isPrivate && !!c.privateChatId && m.chatId === c.privateChatId;
  const globalGroup = !!channel.globalGroups && !m.isPrivate && globalGroupAllowed(configSpace, channel.id, c, m.chatId);
  const space = privateEntry || globalGroup ? 'private' : configSpace;
  const origin = {
   platform: channel.id, configSpace, appId: c.appId, senderId: m.senderId, senderName: m.senderName, senderType: m.senderType,
   chatId: m.chatId, messageId: m.messageId, threadId: m.threadId || null, isPrivate: m.isPrivate, globalGroup, isOwner: true, selfId: x.self,
  };
  const locale = localeForOrigin({isOwner: true, teamUserId: null, configSpace, chatId: m.chatId, isPrivate: m.isPrivate}, configSpace);
  return withLocale(locale, () => {
   const reply = ownerCommand(stripLeadingMention(m.text), {
    space, origin, sessionBase: sessionBase(space, origin), messageRowId: row.id, cancelPending: cancelPendingInbound,
   });
   if (reply) enqueue(origin, reply, {kind: 'notice'});
   markHandled(row.id, 'replied');
   react(collabSettings().okEmoji || 'Get');
  });
 }
 if ((ambient || (row.implicit && implicit)) && groupQuietUntil(m)) { markHandled(row.id,'quiet'); return; }
 if (ambient) return ambientCollect(configSpace, channel, c, m, row);
 if (m.backfill) {
  if (row.addressed && !row.handled && !row.task_id) markHandled(row.id, 'ignored');
  return;
 }
 if (!(row.addressed || (row.implicit && collabSettings().implicitReplies))) return;
 const privateEntry = isSupervisor(configSpace, channel.id, c.appId) && m.isPrivate && isOwner && !!c.privateChatId && m.chatId === c.privateChatId;
 const globalGroup = !!channel.globalGroups && !m.isPrivate && globalGroupAllowed(configSpace, channel.id, c, m.chatId);
 const space = privateEntry || globalGroup ? 'private' : configSpace;
 const origin = {
  platform: channel.id, configSpace, appId: c.appId, senderId: m.senderId, senderName: m.senderName, senderType: m.senderType,
  chatId: m.chatId, messageId: m.messageId, threadId: m.threadId || null, isPrivate: m.isPrivate, globalGroup, isOwner, selfId: x.self,
  ...(implicitThread ? {implicitThread: true} : {}), ...(x.origin || {}), ...(x.durableReply ? {cardTap: x.durableReply} : {}),
 };
 const memberDirect = !isOwner && m.senderType !== 'app';
 let teamUserId: string | null = null;
 if (IS_TEAM && memberDirect) {
  try {
   const decision = chatAdmission(configSpace, {platform:channel.id, appId:c.appId, senderId:m.senderId});
   teamUserId = decision.userId;
   Object.assign(origin,{teamAdmission:decision.delegated?'delegated':'review',teamUserId:decision.userId});
  } catch (error:any) {
   if (error.statusCode !== 403) throw error;
   markHandled(row.id,'denied');
   if (!implicit) enqueue(origin,translate(localeForOrigin({configSpace},configSpace),
    'This account cannot start work here. Ask a workspace owner to verify your membership.',error.message),{kind:'notice'});
   return;
  }
 }
 // Resolve the authenticated audience before running extension hooks and commands.
 const locale=localeForOrigin({isOwner,teamUserId,configSpace,chatId:m.chatId,isPrivate:m.isPrivate},configSpace);
 return withLocale(locale,async () => {
  if (isOwner && m.isPrivate && repliedTo?.kind === 'question') {
   const id = await createAnswerTurn(repliedTo.id, m.text.trim());
   if (!id) markHandled(row.id, 'ignored');
   else {
    db.prepare('UPDATE chat_messages SET task_id=?, handled=NULL WHERE id=?').run(id, row.id);
    react();
   }
   return;
  }
  // Private member conversations never enter the space-wide message archive.
  if (!(m.isPrivate && (IS_TEAM || (isOwner && repliedTo?.kind === 'ask')))) archiveMessage(space, channel, c, m);
  const command0 = nudged(c.appId, m) || m.text.trim();
  const hookRes = await inboundBefore({...m, text: command0}, {channel, configSpace, space, origin, isOwner, row, repliedTo, implicit});
  if (hookRes?.drop) {
   markHandled(row.id, 'ignored');
   return;
  }
  if (typeof hookRes?.reply === 'string') {
   enqueue(origin, hookRes.reply, {kind: 'notice'});
   markHandled(row.id, 'replied');
   return;
  }
  const command = typeof hookRes?.m?.text === 'string' ? hookRes.m.text.trim() : command0;
  const link = (id: string) => {
   db.prepare('UPDATE chat_messages SET task_id=?, handled=NULL WHERE id=?').run(id, row.id);
   if (!implicit) react();
  };
  if(!implicit&&!x.hasFiles&&m.senderType==='user'
    &&(!m.replyTo||repliedTo?.task_id)&&!['approval','opapproval','question','ask'].includes(repliedTo?.kind)
    &&checkProgress(space,origin,command,repliedTo?.task_id)){
   markHandled(row.id,groupQuietUntil(origin)?'quiet':'replied');
   return;
  }
  const small = !command.startsWith('/') && !x.hasFiles ? trivialKind(command, m.senderType === 'app') : null;
  if (small && !shouldBypassTrivialAck(c, m, command, small, repliedTo, x.self)) {
   if (channel.react) {
    markHandled(row.id, implicit ? 'ignored' : 'reacted');
    const cs = collabSettings();
    if (!implicit) react(small === 'ack' ? cs.okEmoji || 'Get' : cs.socialEmoji || 'OBSESSED');
   } else {
    const quick = implicit ? null : channel.greet?.(command, isOwner) || null;
    markHandled(row.id, quick ? 'replied' : 'ignored');
    if (quick) enqueue(origin, quick, {kind: 'notice'});
   }
   return;
  }
  if (implicit) {
   if (m.senderType === 'app' && !agentBudgetOk(c.appId, m.chatId, false)) {
    markHandled(row.id, 'budget');
    return;
   }
   const id = await taskCreate(space, tr('Listening: ','旁听：') + command.replace(/\s+/g, ' ').slice(0, 70), command, 'qa', {...origin, implicit: true}, true);
   link(id);
   return;
  }
  if (isOwner && repliedTo?.ref && repliedTo.kind === 'ask') {
   try {
    answerQuestion(repliedTo.ref, command);
    enqueue(origin, tr('Answer recorded. The task will continue.','已转给任务，它会接着做。'), {kind: 'notice'});
   } catch (e: any) { enqueue(origin, e.message, {kind: 'notice'}); }
   markHandled(row.id, 'reacted');
   return;
  }
  if (isOwner && repliedTo?.ref) {
   const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(repliedTo.ref);
   if (t && repliedTo.kind === 'approval' && t.status === 'awaiting_approval' && (approvalWords.test(command) || rejectWords.test(command))) {
    const yes = approvalWords.test(command);
    decide(t, yes);
    if (quietRefusal(origin, yes)) react(collabSettings().okEmoji || 'Get');
    else enqueue(origin, (yes ? tr('Approved: ','已批准：') : tr('Rejected: ','已拒绝：'))+t.title, {kind: 'notice'});
    link(t.id);
    return;
   }
  }
  if (isOwner) {
   const plain = command.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/^@\S+\s+/, '').trim();
   for (const [kind, k] of choiceKinds()) {
    if (!k.answer) continue;
    const hit = plain.match(k.answer.pattern);
    const ref = hit ? hit[1] : repliedTo?.kind === kind && repliedTo.ref && k.answer.quoted.test(plain) ? String(repliedTo.ref) : null;
    if (!ref) continue;
    let reply: string;
    try { reply = k.answer.handle(ref); } catch (e: any) { reply = String(e?.message || e); }
    enqueue(origin, reply, {kind: 'notice'});
    markHandled(row.id, 'reacted');
    react(collabSettings().okEmoji || 'Get');
    return;
   }
   const code = plain.match(APPROVAL_CODE);
   const quoted = repliedTo?.kind === 'opapproval' && repliedTo.ref ? plain.match(APPROVAL_QUOTED) : null;
   if (code || quoted) {
    const yes = AFFIRMATIVE.test((code ?? quoted)![1]);
    try {
     const id=String(code?code[2]:repliedTo.ref).trim().toLowerCase();
     const approval=db.prepare('SELECT direct,task_id FROM op_approvals WHERE id=?').get(id);
     if(approval?.direct){
      // Only the private recipient of the approval notice can answer by code or card.
      const delivered=m.isPrivate&&m.senderType!=='app'&&db.prepare(`SELECT 1 FROM outbox
       WHERE kind='opapproval' AND ref=? AND task_id=? AND status='sent'
        AND json_extract(origin,'$.configSpace')=? AND json_extract(origin,'$.platform')=?
        AND json_extract(origin,'$.appId')=? AND json_extract(origin,'$.isPrivate')=1
        AND json_extract(origin,'$.senderId')=?
        AND (json_extract(origin,'$.chatId')=? OR
         (json_extract(origin,'$.ownerDM')=1 AND json_extract(origin,'$.openId')=?))`)
       .get(id,approval.task_id,configSpace,channel.id,c.appId,m.senderId,m.chatId,m.senderId);
      if(!delivered){
       enqueue(origin,tr('Please respond in the private conversation that received the request.','请在收到审批请求的私聊中答复。'),{kind:'notice'});
       markHandled(row.id,'denied');
       return;
      }
     }
     const r = decideApproval(id, yes);
     const after = r.followUp ? tr('\nThe original task ended. A new run will continue it and reply in the original conversation.','\n申请它的任务已经结束，已开一轮接着执行，结果回到原来的对话。') : '';
     if (!quietRefusal(origin, yes)) enqueue(origin, tr('{action}: {summary}{after}','{action}：{summary}{after}',
      {action:yes?tr('Approved','已批准'):tr('Rejected','已拒绝'), summary:r.summary.slice(0,150),after}), {kind:'notice'});
    } catch (e: any) { enqueue(origin, e.message, {kind: 'notice'}); }
    markHandled(row.id, 'reacted');
    react(collabSettings().okEmoji || 'Get');
    return;
   }
   const said = decideHere(plain, origin);
   if (said) {
    if (!quietRefusal(origin, !said.rejected)) enqueue(origin, said.message, {kind: 'notice'});
    markHandled(row.id, 'reacted');
    react(collabSettings().okEmoji || 'Get');
    return;
   }
  }
  if (isOwner && command.startsWith('/')) {
   const reply = ownerCommand(command, {
    space, origin, sessionBase: sessionBase(space, origin), messageRowId: row.id, cancelPending: cancelPendingInbound,
   });
   if (reply) {
    const silentRefusal = quietRefusal(origin, !/^\/(拒绝|reject)(?:\s|$)/i.test(command));
    if (!silentRefusal) enqueue(origin, reply, {kind: 'notice'});
    else react(collabSettings().okEmoji || 'Get');
    markHandled(row.id, silentRefusal ? 'reacted' : 'replied');
    return;
   }
  }
  if (command.startsWith('/')) {
   const extReply = await inboundCommand(command, {space, origin, sessionBase: sessionBase(space, origin), isOwner, m});
   if (extReply) {
    enqueue(origin, extReply, {kind: 'notice'});
    markHandled(row.id, 'replied');
    return;
   }
  }
  if (m.senderType === 'app' && !agentBudgetOk(c.appId, m.chatId)) {
   budgetDrop(channel, c, m, row, configSpace);
   return;
  }
  const delegated = memberDirect && (origin as any).teamAdmission !== 'review';
  if (!implicit) react();
  const CONTINUATION_RE = /^(?:(?:continue|go ahead|start|use this|also|yes|ok|add|update)\b|直接|继续|开始|用这|改一下|按这|根据这(?:个|份|些|张)|照这(?:个|份|些|张)|再|补|顺便|还有|好的|行|可以|对|是的|嗯)/i;
  const linkOnly = (id: string) => db.prepare('UPDATE chat_messages SET task_id=?, handled=NULL WHERE id=?').run(id, row.id);
  const item: BurstItem = {command, origin, link: linkOnly, continued: repliedTo?.task_id || null, rowId: row.id};
  const key = JSON.stringify([space, channel.id, c.appId, m.chatId, m.threadId, m.senderType, m.senderId, isOwner, (origin as any).teamUserId, delegated]);
  const dispatch = async (items: BurstItem[]) => {
   const requested = items.some(i => TASK_PREFIX.test(i.command));
   const work = isOwner || requested || memberDirect;
   const prompt = items.map(i => i.command.replace(TASK_PREFIX, '')).join('\n\n');
   const last = items[items.length - 1], at = last.origin;
   const incoming = delegated ? {...at, delegated: true} : at;
   const approved = !work || isOwner || delegated;
   const source = {space_id: space, mode: work ? 'work' : 'qa', approved, origin: incoming};
   // Resolve the quote at flush time. A burst may span several messages and a change of task state.
   const quotes = [...new Set(items.map(i => i.continued).filter(Boolean))];
   const quoted: any = quotes.length === 1 && db.prepare('SELECT id,origin,mode,approved,space_id,session_key FROM tasks WHERE id=?').get(quotes[0]!);
   const sessionKey = canContinueChat(source, quoted) && currentChatBranch(quoted) ? quoted.session_key : null;
   if (work && approved && !requested && at.chatId && prompt.length <= 3000 && (!quotes.length || sessionKey)) {
    const active: any = db.prepare(`SELECT id,origin,mode,approved,space_id,session_key FROM tasks WHERE space_id=? AND mode='work' AND status='running'
     AND json_extract(origin,'$.appId')=? AND json_extract(origin,'$.chatId')=?
     AND json_extract(origin,'$.senderId')=? AND (? IS NULL OR id=?)
     AND coalesce(json_extract(origin,'$.threadId'),'')=? AND coalesce(json_extract(origin,'$.implicit'),0)=0
     ORDER BY created DESC LIMIT 1`).get(space, c.appId, at.chatId, at.senderId, quoted?.id || null, quoted?.id || null, at.threadId || '');
    const hasAtt = /\[(?:文件|图片|File|Image)(?:\s|\]|：|:)|img_v|file_v/i.test(prompt);
    const shortCont = prompt.length <= 80 && CONTINUATION_RE.test(prompt.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/^@\S+\s+/, '').trim());
    if (canContinueChat(source, active) && (quoted || hasAtt || shortCont) && currentChatBranch(active)) {
     const who = isOwner ? tr('{owner} (owner)','{owner}本人',{owner:OWNER}) : (at.senderName || at.senderId || tr('member','成员'));
     const notice = getLocale()==='en'
      ? `[Same conversation] ${who}: ${prompt}\nThis follow-up belongs to the active task. Incorporate it in the current response and avoid duplicate acknowledgments or deliveries.`
      : `【同一会话的新补充】${who}：${prompt}\n已合并进当前正在进行的任务（不另开并发分支）；若为补充材料或催办/确认，直接纳入本轮处理，避免重复回执或交多版成品。`;
     const payload = JSON.stringify({
      space, title: prompt.replace(/\s+/g, ' ').slice(0, 80), prompt, mode: 'work',
      origin: incoming, approved: now(),
     });
     db.prepare('INSERT INTO task_notices(task_id,from_task,text,created,payload) VALUES(?,NULL,?,?,?)')
      .run(active.id, notice, now(), payload);
     for (const i of items) i.link(active.id);
     event('progress', tr('Attached the follow-up to active task {id}.','同会话补充消息/附件已合并到在途任务 {id}',{id:active.id.slice(0,8)}), space, active.id);
     return;
    }
   }
   const id = await taskCreate(
    space, prompt.replace(/\s+/g, ' ').slice(0, 80), prompt, source.mode, incoming, approved, sessionKey,
   );
   for (const i of items) i.link(id);
   if (!groupQuietUntil(at)) channel.typing?.(c, at);
   const granted = work && !isOwner && !delegated && !memberDirect ? await startGranted(id, space) : '';
   if (granted) enqueue(at, tr('Starting task {id} under {owner}’s standing grant “{grant}”.','按{owner}的预先授权「{grant}」直接开始（{id}）。',{owner:OWNER,grant:granted,id:id.slice(0,8)}), {taskId: id, kind: 'progress'});
   if (work && !isOwner && !delegated && !granted) {
    enqueue(at, tr('Request {id} is waiting for {owner} to approve it.','已记录请求，等待{owner}批准（{id}）。',{owner:OWNER,id:id.slice(0,8)}), {taskId: id, kind: 'progress'});
    const ownerLocale = localeForOrigin({isPrivate:true,ownerDM:true},configSpace);
    const where = chatContext(c.appId, m.chatId, now()).chatName || withLocale(ownerLocale,()=>channel.appName+(m.isPrivate ? tr(' DM','私聊') : tr(' group','群聊')));
    const who = `${m.senderName || m.senderId}${m.senderType === 'app' ? translate(ownerLocale,' (agent)','（agent）') : ''}`;
    withLocale(ownerLocale,()=>announceRequest(id, who, where, prompt, {space: configSpace, kind: channel.id, config: c}));
   }
  };
  // The channel can acknowledge a durable reply only once it has left the in-memory burst buffer.
  if (x.durableReply) await dispatch([item]);
  else burstCollect(key, item, items => withLocale(locale, () => dispatch(items)));
 });
}
