import {localeForOrigin, t as tr, translate} from '../../i18n/server.ts';
import {handoverOrigin, workRequestOrigin, taskAuthority} from '../../access/authority.ts';
// Broker routes — A run reports back: dispatch and wakes, checkpoints, the result, a failure (handled by the harness layer), progress, work requests and questions to the owner.
// Entry point: lifecycleRoutes(broker) registers POST /dispatch/:space, GET /idle, POST /checkpoint, POST /result,
// POST /failure, POST /progress, POST /request, POST /question, GET /question/:id.
import {sessionKeyOf} from '../../container/files.ts';
import {randomUUID} from 'node:crypto';
import {renameSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, event, now, collabSettings, rotateSession} from '../../store.ts';
import {saveCheckpoint} from '../../tasks/continuity.ts';
import {transitionTask} from '../../tasks/fsm.ts';
import {handleFailure} from '../../harness.ts';
import {recordEpisode, memoryDirFor, settleMemory} from '../../knowledge/memory.ts';
import {inferLegacyNextWake, nextOccurrence} from '../../tasks/recurrence.ts';
import {sessionBase, enqueue, alreadySent, chatContext, unbackedClaims} from '../../conversation/collab.ts';
import {announceQuestion, announceRequest, ownerInbox, startGranted} from '../desk.ts';
import {channelOf} from '../../channel.ts';
import {noticeTaskTitle} from '../../conversation/decision-notice.ts';
import {kick, running, spaceInit, taskCreate, retryRecurring} from '../../tasks/scheduler.ts';
import {noteSessionRun, orphanNotices, placeTaskReply, woke} from '../../conversation/conversation.ts';
import {OWNER} from '../../profile.mjs';
import {disclosable, ownerReleased, ownerSeat} from '../../access/index.ts';
import {fromHook, tierOfUser} from '../../access/who.ts';

import type {FastifyInstance} from 'fastify';
import {worker, scheduleKey, ownerConfig} from '../context.ts';

const RESULT_MAX_CHARS = 200000;
const USAGE_JSON_MAX_CHARS = 2000;
const CLI_MESSAGE_MAX_CHARS = 20000;
const SENT_MESSAGE_SQL = "SELECT 1 FROM outbox WHERE task_id=? AND kind='message'";
const LAST_SAID_SQL = "SELECT text FROM checkpoints WHERE task_id=? AND kind='assistant' ORDER BY id DESC LIMIT 1";

// The scheduler's own calls carry the scheduler key, not a worker token.
function fromScheduler(req: any) {
 return req.headers.authorization === `Bearer ${scheduleKey}`;
}

// The prompt a scheduled task wakes with: the reason for the wake is added once.
function wakePrompt(task: any, schedule: any) {
 if (String(task.prompt || '').includes('\n\n【唤醒】')) return task.prompt;
 const reason = String(schedule?.reason || '').trim();
 return task.prompt + (reason ? tr("\n\n【唤醒】At the scheduled time: {reason}", "\n\n【唤醒】到点后：{reason}", {reason}) : tr("\n\n【唤醒】Follow up at the scheduled time.", "\n\n【唤醒】到点继续跟进"));
}

// Silent results ("静默"/empty) are allowed for patrol rounds that found nothing worth saying.
// A [静默] anywhere counts too when every other line only reasons about whether to answer
// ("这条只是抄送，不需要我回复。\n\n[静默]"); a line that really says something to people keeps the result alive, and the
// outbound check then holds any self-narrated reasoning in it.
const SILENT_MARK = /\[静默\]|【静默】|NO_REPLY/g;
const SILENT_ONLY = /^\s*(\[静默\]|【静默】|静默|NO_REPLY)\s*$/;
const SILENT_AT_END = /(\[静默\]|【静默】|NO_REPLY)\s*$/;
const META_REASONING = /按(?:规则|约定)|(?:没有|不是)在?问我|(?:不需要|无需|不用|不必)我?(?:回复|回应|回答|答复)|只是(?:抄送|告知|通知)|告知消息|通知消息|保持静默|我(?:应该|该|可以)(?:简短)?回/;
function onlyMetaReasoning(text: string) {
 const lines = text.split('\n').map(l => l.replace(SILENT_MARK, '').trim()).filter(Boolean);
 return lines.every(l => META_REASONING.test(l));
}
function isSilent(task: any, text: string) {
 if (task.mode === 'distill' || !text.trim()) return true;
 if (SILENT_ONLY.test(text) || SILENT_AT_END.test(text)) return true;
 const marked = text.search(SILENT_MARK) >= 0;
 return marked && onlyMetaReasoning(text);
}

// A chat task that failed mid-run or without replying: only the owner is told. A failure note in a colleagues' group is
// internal process talk that nobody there can act on.
const BLOCKED_ERROR_SHOWN = 300;
function tellOwnerBlocked(task: any, o: any, err: string) {
 const to = ownerInbox(ownerConfig(o, task?.space_id));
 if (!to) return;
 const locale = localeForOrigin(to);
 const where = placeOf(o,locale);
 const asker = askerOf(o,locale);
 const sentMidway = !!db.prepare("SELECT 1 FROM outbox WHERE task_id=? AND kind='message' AND status IN ('sent','pending','sending')").get(task.id);
 const text = sentMidway
  ? translate(locale, "The task “{third}” from {asker} in “{where}” stopped mid-run after sending an earlier update.\nError: {fourth}\nTask {fifth}", "这条中途中断没能完成（{asker} 在「{where}」：{third}；此前已发过回执/进展，但最终结果未产出）。\n错误：{fourth}\n任务 {fifth}", {asker, where, third: task.title.slice(0, 60), fourth: err.slice(0, BLOCKED_ERROR_SHOWN), fifth: task.id.slice(0, 8)})
  : translate(locale, "The task “{third}” from {asker} in “{where}” could not finish. The sender received no reply.\nError: {fourth}\nTask {fifth}", "这条没能处理完（{asker} 在「{where}」：{third}），对方没有收到任何回复。\n错误：{fourth}\n任务 {fifth}", {asker, where, third: task.title.slice(0, 60), fourth: err.slice(0, BLOCKED_ERROR_SHOWN), fifth: task.id.slice(0, 8)});
 return enqueue(to,text,{taskId:task.id,kind:'notice',ref:`blocked:${task.attempts ?? 0}`});
}

// Who asked and where, for notices to the owner (approval requests, failures).
function askerOf(o: any, locale = localeForOrigin({ownerDM:true},o.configSpace)) {
 if (o.cliName) return translate(locale, "CLI user {cliName}", "成员 {cliName}", {cliName: o.cliName});
 const name = o.senderName || o.senderId || translate(locale, "Dashboard task", "看板任务");
 return o.senderType === 'app' ? `${name}（agent）` : name;
}
function placeOf(o: any, locale = localeForOrigin({ownerDM:true},o.configSpace)) {
 if (fromHook(o)) return translate(locale, "Webhook ({hook})", "外部推送（{hook}）", {hook: o.hook});
 if (!o.chatId) return o.cli ? translate(locale, "CLI", "命令行") : translate(locale, "Dashboard", "看板");
 const name = chatContext(o.appId, o.chatId, now()).chatName;
 const app = channelOf(o.platform)?.appName || String(o.platform || '');
 return name || `${app}${o.isPrivate ? translate(locale, " direct message", "私聊") : translate(locale, " group chat", "群聊")}`;
}

// A session whose task read what this chat may not see keeps its notes sealed away from the next round.
function sealNotes(spaceId: string, sessionKey: string) {
 const notes = join(root, 'spaces', spaceId, 'sessions', sessionKey, 'notes.md');
 try {
  renameSync(notes, notes.replace(/notes\.md$/, 'notes.sealed.md'));
 } catch {/* No notes in this session. */}
}

export function lifecycleRoutes(broker: FastifyInstance) {
 broker.post('/dispatch/:space', async (req: any, reply) => {
  if (!fromScheduler(req)) return reply.code(401).send({error: tr("Unauthorized.", "未授权")});
  if (!db.prepare('SELECT 1 FROM spaces WHERE id=?').get(String(req.params.space))) return reply.code(404).send({error: tr("Space not found.", "场景不存在")});
  kick();
  return {busy: [...running.values()].some((p: any) => p.space === req.params.space)};
 });
 broker.get('/idle', async (req) => {
  const w = worker(req);
  return {pending: !!db.prepare("SELECT id FROM tasks WHERE space_id=? AND status='queued'").get(w.space_id)};
 });
 broker.post('/checkpoint', async (req: any) => {
  const w = worker(req, true);
  const token = String(req.headers.authorization?.replace(/^Bearer /, ''));
  const kind = String(req.body.kind || 'progress');
  saveCheckpoint(w.task_id, w.task.executor, kind, String(req.body.text || '').split(token).join('[redacted]'));
  return {ok: true};
 });

 broker.post('/result', async (req: any) => {
  const w = worker(req), b = req.body || {};
  if (w.task.status !== 'running') return {ok: true, ignored: true};
  const attempts = Number(w.task.attempts ?? 0);
  const text = String(b.text || '').slice(0, RESULT_MAX_CHARS);
  // Before this round's own result is recorded: did an earlier round finish (a scheduled wake)?
  const woken = woke(w.task);
  const pending = w.task.pending_schedule ? JSON.parse(w.task.pending_schedule) : null, schedule = b.schedule || pending;
  const origin = JSON.parse(w.task.origin || '{}'), cliTask = !!origin.cli;
  const canSchedule = w.task.mode === 'work' && !(cliTask && tierOfUser(String(origin.cliUser || '')) === 'visitor');
  const scheduled = canSchedule && schedule && new Date(schedule.at).getTime() > Date.now();
  const RECURRING = /每天|每日|每周|每月|每年|定期|定时|日报|周报|月报/;
  const STOPPED = /不再提醒|已停止|已取消|已过期|最后一天|最后一条|已结束|停发/;
  const wakePart = String(w.task.prompt || '').includes('【唤醒】') ? String(w.task.prompt).split('【唤醒】').slice(1).join('\n') : '';
  // Structured recurrence takes priority over recovering an inferred schedule from a legacy task.
  const canAuto = canSchedule && !scheduled && !STOPPED.test(text);
  const fromRec = canAuto && origin.recurrence ? nextOccurrence(origin.recurrence) : null;
  const legacy = canAuto && !fromRec && woken && w.task.attempts >= 2 && RECURRING.test(`${w.task.title}\n${wakePart}`);
  const autoNext = fromRec || (legacy ? inferLegacyNextWake(w.task) : null);
  const nextWake = scheduled ? new Date(schedule.at).toISOString() : autoNext;

  // Choose one destination before writing. A retry must never expose a transient completed task.
  const silent = isSilent(w.task, text);
  const authority = taskAuthority(w.task);
  const retry = silent && !nextWake && !woken && !origin.handedTo && ['owner','approved','delegated'].includes(authority)
   && !origin.implicit && !origin.implicitThread && !cliTask && !fromHook(origin)
   && !/【(?:已批准|请继续)·由你执行】/.test(w.task.prompt) && !db.prepare(SENT_MESSAGE_SQL).get(w.task_id);
  let prompt: string | undefined;
  if (nextWake) {
   prompt = wakePrompt(w.task, scheduled ? schedule : {reason: tr("Automatically rescheduled", "按周期自动续排")});
  } else if (retry) {
   const reminder = authority === 'approved'
    ? tr("【已批准·由你执行】{OWNER} approved this request.", "【已批准·由你执行】{OWNER}已经批准这条请求。", {OWNER})
    : tr("【请继续·由你执行】Continue the original request within its existing permissions.", "【请继续·由你执行】请按原请求和已有权限处理。");
   prompt = tr("{reminder} Tell the requester the result or what is blocking you.\n\n", "{reminder}请把结果或遇到的具体问题告诉发起人。\n\n", {reminder}) + w.task.prompt;
  }
  const moved = transitionTask(w.task_id, nextWake ? 'scheduled' : retry ? 'queued' : 'complete', {
   from: 'running',
   expectedAttempts: attempts,
   publish: retry,
   set: {
    result: text, prompt, next_wake: nextWake, pending_schedule: null,
    session_id: b.sessionId ? String(b.sessionId) : undefined,
    usage: b.usage ? JSON.stringify(b.usage).slice(0, USAGE_JSON_MAX_CHARS) : undefined,
   },
  });
  if (!moved.ok) return {ok: true, ignored: true};
  noteSessionRun(sessionKeyOf(w.task), {spaceId:w.space_id});
  saveCheckpoint(w.task_id, w.task.executor, 'result', text);
  if (retry) {
   event('progress', tr("No reply was returned. The task was queued again with its original permissions.", "工作未返回答复，已按原权限重新排队"), w.space_id, w.task_id);
   return {ok: true};
  }
  // A CLI member's round that waits for more (a job to finish): its text reaches the terminal now, the task wakes later.
  if (scheduled && cliTask && text.trim()) event('cli_message', text.slice(0, CLI_MESSAGE_MAX_CHARS), w.space_id, w.task_id);
  if (!scheduled) {
   if (autoNext) {
    const how = fromRec ? tr("Next recurrence scheduled", "按结构化周期自动续排") : tr("The agent did not schedule another run. The server used the previous schedule", "模型漏排唤醒，服务端已按历史时间自动续排");
    event('progress', tr("{how} for {autoNext}.", "{how}至 {autoNext}", {how, autoNext}), w.space_id, w.task_id);
    if (legacy) {
     const to = ownerInbox(ownerConfig(origin, w.space_id));
     if (to) enqueue(to, translate(localeForOrigin(to), "Scheduled task “{first}” ({second}) did not specify another run. It will run again at {autoNext}.", "定时任务「{first}」（{second}）本轮未显式排下一次，已自动续排至 {autoNext}。", {first: noticeTaskTitle(w.task.title,origin,localeForOrigin(to)).slice(0,60), second: w.task_id.slice(0, 8), autoNext}), {taskId: w.task_id, kind: 'notice'});
    }
   } else if (legacy) {
    const locale=localeForOrigin({ownerDM:true},w.space_id);
    const msg = translate(locale, "Scheduled task “{first}” ({second}) ran {third} times and finished without scheduling another wake. Ask me to resume it if needed.", "定时任务「{first}」（{second}）已运行 {third} 次，本轮结束时没有安排下次唤醒，已自动转为完成。若需继续，请叫我恢复。", {first: noticeTaskTitle(w.task.title,origin,locale).slice(0,60), second: w.task_id.slice(0, 8), third: w.task.attempts});
    event('alert', msg, w.space_id, w.task_id);
    const to = ownerInbox(ownerConfig(origin, w.space_id));
    if (to) enqueue(to, msg, {taskId: w.task_id, kind: 'notice'});
   }
  }
  // The quick overheard round handed over: escalate directly to the main chat session on the work model.
  const handover = !!origin.implicit && !origin.escalated && /^\s*\[(?:转交|ESCALATE)\]/.test(text);
  if (handover) {
   const title = tr("Listening handoff: ", "旁听转交：") + String(w.task.title).replace(/^旁听：/, '').slice(0, 60);
   // Escalation chooses the stronger model. The task remains an overheard, read-only turn.
   void taskCreate(w.space_id, title, w.task.prompt, 'qa', handoverOrigin(origin), true, null)
    .catch(e => event('error', tr("Listening handoff failed: ", "旁听转交失败：") + String(e?.message).slice(0, 200), w.space_id, w.task_id));
  }
  const placed = placeTaskReply(w.task_id,origin,text,undefined,woken);
  const repeat = !silent && !handover ? alreadySent(w.task_id, placed.origin, placed.body) : null;
  if (repeat) {
   event('progress', tr("Skipped the final reply in the original conversation. Reason: {repeat}", "最终答复{repeat}，未再发到原会话", {repeat}), w.space_id, w.task_id);
  }
  // Web and dashboard clients read the task result directly. Only channels have a reply destination.
  const hasChat = w.task.mode !== 'distill' && !!origin.chatId && origin.platform !== 'dashboard' && origin.platform !== 'web' && !origin.cli && !fromHook(origin);
  const ROUND_REPORT = /^\s*(?:本轮(?:完成|结果|进展|小结|汇总)|(?:巡检|跟进|第\s*\d+\s*轮)[^\n]{0,24}(?:完成|摘要|小结|结果))/;
  const routeReportToOwner = woken && !origin.isPrivate && !!origin.chatId && (origin.reportTo === 'owner' || ROUND_REPORT.test(placed.body));
  if (hasChat && !silent && !handover && !repeat) {
   if (routeReportToOwner) {
    const to = ownerInbox(ownerConfig(origin, w.space_id));
    if (to) {
     enqueue(to, translate(localeForOrigin(to), "[Scheduled report · {first}]\n{body}", "【定时汇报 · {first}】\n{body}", {first: String(w.task.title || '').slice(0, 40), body: placed.body}), {taskId: w.task_id, kind: 'notice'});
     event('progress', tr("The scheduled report went to the owner privately.", "定时任务本轮汇报已转私信主人，未发到群里"), w.space_id, w.task_id);
    }
   } else {
    // "已发到群里" with nothing sent anywhere is held for the owner (unbackedClaims), like a leak.
    const hold = unbackedClaims(w.task, placed.body);
    enqueue(placed.origin, placed.body, {taskId: w.task_id, hold});
   }
  }
  if (!scheduled) orphanNotices(w.task);
  const fresh: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(w.task_id), base = sessionBase(w.space_id, origin);
  const tainted = !ownerSeat(origin) && !ownerReleased(fresh) && !disclosable(fresh, origin);
  if (tainted && fresh.session_key) sealNotes(w.space_id, fresh.session_key);
  try {
   // memoryDirFor looks at the task as it started; the taint this turn picked up is in fresh.taint.
   settleMemory(memoryDirFor({...fresh, taint: '[]'}), w.task_id, tainted);
  } catch (e: any) {
   console.error('[memory settle]', String(e?.message || e).slice(0, 200));
  }
  // The configured context cap and the disclosure fence apply in every distribution.
  const isolated = origin.distillLite || origin.ownerAnswerId || fresh.session_key?.startsWith('listen-');
  const oversized = !origin.implicit && !origin.escalated && Number(b.usage?.contextTokens) > collabSettings().rotateTokens;
  if (base && !isolated && (tainted || oversized)) {
   rotateSession(base);
   event('progress', tr("Context rotated. The handoff record is available in the new session.", "会话上下文已轮换：保留交接记录，下一条消息使用新上下文"), w.space_id, w.task_id);
  }
  const willWake = fresh.status === 'scheduled';
  event(willWake ? 'scheduled' : 'complete', willWake ? tr("This run finished and the next wake is scheduled.", "本轮完成，已安排下次唤醒") : tr("Task completed.", "任务已完成"), w.space_id, w.task_id);
  try {
   recordEpisode(w.task_id);
  } catch (e: any) {
   console.error('[memory]', String(e?.message || e).slice(0, 200));
  }
  return {ok: true};
 });

 broker.post('/failure', async (req: any) => {
  const w = worker(req);
  if (w.task.status !== 'running') return {ok: true, ignored: true};
  const attempts = Number(w.task.attempts ?? 0);
  const err = String(req.body?.error || tr("Execution failed.", "执行失败"));
  // A usage limit, a failed model service or a safeguard refusal: another harness takes the task over, or it reruns
  // after the reset (server/harness.ts handleFailure). Anything else blocks the task and tells the chat once.
  const lastSaid: any = db.prepare(LAST_SAID_SQL).get(w.task_id);
  const handled = handleFailure(w.task, err, String(lastSaid?.text || ''));
  if (handled) {
   if (handled === 'takeover') void spaceInit(w.space_id).catch(() => {});
   return {ok: true};
  }
  if (retryRecurring(w.task, err)) return {ok: true};
  const o = JSON.parse(w.task.origin || '{}');
  const background = w.task.mode === 'distill' || !!o.implicit;
  if (background) {
   const moved = transitionTask(w.task_id, 'cancelled', {
    from: 'running',
    expectedAttempts: attempts,
    set: {error: err.slice(0, 1500)},
   });
   if (!moved.ok) return {ok: true, ignored: true};
   orphanNotices(w.task);
   event('progress', tr("{first} ended without completing: {second}", "{first}未能完成，已自动结束：{second}", {first: w.task.mode === 'distill' ? tr('Knowledge maintenance','知识整理') : tr('Listening','旁听'), second: err.slice(0, 120)}), w.space_id, w.task_id);
  } else {
   const moved = transitionTask(w.task_id, 'blocked', {
    from: 'running',
    expectedAttempts: attempts,
    publish: false,
    set: {error: err.slice(0, 1500)},
   });
   if (!moved.ok) return {ok: true, ignored: true};
   orphanNotices(w.task);
   const askedFromOutside = (o.chatId && !o.implicit) || fromHook(o);
   const alreadySentResult = !!db.prepare("SELECT 1 FROM outbox WHERE task_id=? AND kind='result' AND status IN ('sent','pending','sending')").get(w.task_id);
   const alreadyAlerted = !!db.prepare("SELECT 1 FROM outbox WHERE task_id=? AND kind='notice' AND ref=?").get(w.task_id, `blocked:${attempts}`);
   let announced = alreadySentResult || alreadyAlerted;
   if (askedFromOutside && !o.connectionGrantId && !announced) {
    announced = !!tellOwnerBlocked(w.task, o, err);
   }
   event('blocked', tr("Task needs attention.", "任务需要处理"), w.space_id, w.task_id,{announced});
  }
  try {
   recordEpisode(w.task_id);
  } catch {}
  return {ok: true};
 });

 broker.post('/progress', async (req: any) => {
  const w = worker(req);
  event('progress', String(req.body?.message || '').slice(0, 800), w.space_id, w.task_id);
  return {ok: true};
 });
 broker.post('/request', async (req: any, reply) => {
  const w = worker(req);
  if (w.task.mode === 'distill') return reply.code(403).send({error: tr("Knowledge maintenance cannot submit work requests.", "知识整理轮不能发起工作申请")});
  const title = String(req.body.title || tr("Pending request", "待批准请求")).slice(0, 150);
  const prompt = String(req.body.prompt || '').slice(0, 60000);
  const origin = workRequestOrigin(w.task);
  const id = await taskCreate(w.space_id, title, prompt, 'work', origin, false);
  const granted = await startGranted(id, w.space_id);
  if (granted) return {id, approved: true, note: tr("Standing grant “{granted}” from {OWNER} approved this request. The new task has started.", "{OWNER}的预先授权「{granted}」已批准，这项工作已作为新任务开始，不用等他", {OWNER, granted})};
  // The same notice a member's /任务 request gets (inbound.ts), so no request_work task waits unseen.
  if (origin.test) event('cli_message', tr("Test task requested approval for “{title}” ({id}).", "测试任务申请批准「{title}」（{id}）。", {title, id}), w.space_id, w.task_id);
  else announceRequest(id, askerOf(origin), placeOf(origin), `${title}\n${prompt}`, ownerConfig(origin, w.space_id),req.body);
  return {id};
 });
 broker.post('/question', async (req: any, reply) => {
  const w = worker(req);
  if (w.task.mode === 'distill') return reply.code(403).send({error: tr("Knowledge maintenance cannot ask the owner questions.", "知识整理轮不能向本人提问")});
  const id = randomUUID();
  db.prepare('INSERT INTO questions VALUES(?,?,?,?,?)').run(id, w.task_id, JSON.stringify(req.body), null, now());
  const announced=announceQuestion(w.task, id, req.body);
  event('question', tr("A task is waiting for your answer.", "任务有问题等待你回答"), w.space_id, w.task_id, {announced:!!announced});
  return {id};
 });
 broker.get('/question/:id', async (req: any, reply) => {
  const w = worker(req);
  const q: any = db.prepare("SELECT answer FROM questions WHERE id=? AND task_id=? AND id NOT LIKE 'dm-%'").get(req.params.id, w.task_id);
  return q || reply.code(404).send({error: tr("Question not found.", "问题不存在")});
 });
}
