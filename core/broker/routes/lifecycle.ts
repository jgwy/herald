// Broker routes — A run reports back: dispatch and wakes, checkpoints, the result, a failure (handled by the harness layer), progress, work requests and questions to the owner.
// Entry point: lifecycleRoutes(broker) registers POST /dispatch/:space, POST /longwake, GET /idle, POST /checkpoint, POST /result,
// POST /failure, POST /progress, POST /request, POST /question, GET /question/:id.
import {sessionKeyOf} from '../../container/files.ts';
import {randomUUID} from 'node:crypto';
import {renameSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, event, now, collabSettings, rotateSession} from '../../store.ts';
import {saveCheckpoint} from '../../tasks/continuity.ts';
import {handleFailure} from '../../harness.ts';
import {recordEpisode, memoryDirFor, settleMemory} from '../../knowledge/memory.ts';
import {longWakeSync, nudgeChamber, LONG_MS} from '../../tasks/longwake.ts';
import {deliverOutbox} from '../../conversation/connectors.ts';
import {sessionBase, enqueue, alreadySent, chatContext, unbackedClaims} from '../../conversation/collab.ts';
import {announceQuestion, announceRequest, ownerInbox, startGranted} from '../desk.ts';
import {channelOf} from '../../channel.ts';
import {kick, running, spaceInit, taskCreate, retryRecurring} from '../../tasks/scheduler.ts';
import {noteSessionRun, orphanNotices, placeReply, placeWoken, woke} from '../../conversation/conversation.ts';
import {OWNER} from '../../profile.mjs';
import {disclosable, ownerReleased, ownerSeat} from '../../access/index.ts';
import {fromHook, tierOfUser} from '../../access/who.ts';

import type {FastifyInstance} from 'fastify';
import {worker, scheduleKey, ownerConfig} from '../context.ts';

const RESULT_MAX_CHARS = 200000;
const USAGE_JSON_MAX_CHARS = 2000;
const CLI_MESSAGE_MAX_CHARS = 20000;
const SCHEDULE_TASK_SQL = "UPDATE tasks SET status='scheduled',result=?,next_wake=?,pending_schedule=NULL,prompt=?,updated=? WHERE id=?";
const COMPLETE_TASK_SQL = "UPDATE tasks SET status='complete',result=?,next_wake=NULL,pending_schedule=NULL,updated=? WHERE id=?";
const SENT_MESSAGE_SQL = "SELECT 1 FROM outbox WHERE task_id=? AND kind='message'";
const LAST_SAID_SQL = "SELECT text FROM checkpoints WHERE task_id=? AND kind='assistant' ORDER BY id DESC LIMIT 1";

// The scheduler's own calls carry the scheduler key, not a worker token.
function fromScheduler(req: any) {
 return req.headers.authorization === `Bearer ${scheduleKey}`;
}

// The prompt a scheduled task wakes with: the reason for the wake is added once.
function wakePrompt(task: any, schedule: any) {
 return schedule.reason && !task.prompt.includes('【唤醒】') ? task.prompt + `\n\n【唤醒】到点后：${schedule.reason}` : task.prompt;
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

// A chat task that failed without saying anything: only the owner is told. A failure note in a colleagues' group is
// internal process talk that nobody there can act on.
const BLOCKED_ERROR_SHOWN = 300;
function tellOwnerBlocked(task: any, o: any, err: string) {
 const to = ownerInbox(ownerConfig(o));
 if (!to) return;
 const where = placeOf(o);
 const asker = askerOf(o);
 const text = `这条没能处理完（${asker} 在「${where}」：${task.title.slice(0, 60)}），对方没有收到任何回复。\n错误：${err.slice(0, BLOCKED_ERROR_SHOWN)}\n任务 ${task.id.slice(0, 8)}`;
 const rich = {
  title: '没能处理完，对方没收到回复', tone: 'fail' as const,
  lines: [`「${task.title.slice(0, 60)}」`],
  fields: [{label: '谁问的', value: asker}, {label: '在哪', value: where}, {label: '任务', value: task.id.slice(0, 8)}],
  note: `错误：${err.slice(0, BLOCKED_ERROR_SHOWN)}`,
 };
 enqueue(to, text, {taskId: task.id, kind: 'notice', rich});
}

// Who asked and where, for notices to the owner (approval requests, failures).
function askerOf(o: any) {
 if (o.cliName) return `朋友 ${o.cliName}`;
 const name = o.senderName || o.senderId || '看板任务';
 return o.senderType === 'app' ? `${name}（agent）` : name;
}
function placeOf(o: any) {
 if (fromHook(o)) return `外部推送（${o.hook}）`;
 if (!o.chatId) return o.cli ? '命令行' : '看板';
 const name = chatContext(o.appId, o.chatId, now()).chatName;
 const app = channelOf(o.platform)?.appName || String(o.platform || '');
 return name || `${app}${o.isPrivate ? '私聊' : '群聊'}`;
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
  if (!fromScheduler(req)) return reply.code(401).send({error: '未授权'});
  if (!db.prepare('SELECT 1 FROM spaces WHERE id=?').get(String(req.params.space))) return reply.code(404).send({error: '场景不存在'});
  kick();
  return {busy: [...running.values()].some((p: any) => p.space === req.params.space)};
 });
 // The long-term chamber's agent (longwake-agent.mjs): start due long-term tasks, list the coming ones.
 broker.post('/longwake', async (req: any, reply) => {
  if (!fromScheduler(req)) return reply.code(401).send({error: '未授权'});
  const r = longWakeSync();
  kick();
  return r;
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
  noteSessionRun(sessionKeyOf(w.task), {});
  const text = String(b.text || '').slice(0, RESULT_MAX_CHARS);
  // Before this round's own result is recorded: did an earlier round finish (a scheduled wake)?
  const woken = woke(w.task);
  saveCheckpoint(w.task_id, w.task.executor, 'result', text);
  if (b.sessionId) db.prepare('UPDATE tasks SET session_id=? WHERE id=?').run(String(b.sessionId), w.task_id);
  if (b.usage) db.prepare('UPDATE tasks SET usage=? WHERE id=?').run(JSON.stringify(b.usage).slice(0, USAGE_JSON_MAX_CHARS), w.task_id);
  const pending = w.task.pending_schedule ? JSON.parse(w.task.pending_schedule) : null, schedule = b.schedule || pending;
  const o0 = JSON.parse(w.task.origin || '{}'), cliTask = !!o0.cli;
  const scheduled = w.task.mode === 'work'
   && !(cliTask && tierOfUser(String(o0.cliUser || '')) === 'visitor')
   && schedule
   && new Date(schedule.at).getTime() > Date.now();
  // A CLI friend's round that waits for more (a job to finish): its text reaches the terminal now, the task wakes later.
  if (scheduled && cliTask && text.trim()) event('cli_message', text.slice(0, CLI_MESSAGE_MAX_CHARS), w.space_id, w.task_id);
  if (scheduled && new Date(schedule.at).getTime() - Date.now() >= LONG_MS) setImmediate(() => nudgeChamber('长期唤醒已更新'));
  if (scheduled) {
   db.prepare(SCHEDULE_TASK_SQL).run(text, new Date(schedule.at).toISOString(), wakePrompt(w.task, schedule), now(), w.task_id);
  } else {
   db.prepare(COMPLETE_TASK_SQL).run(text, now(), w.task_id);
  }
  const origin = JSON.parse(w.task.origin);
  const silent = isSilent(w.task, text);
  // An approved work request that ends silent without having said anything did nothing for the asker (it may read the
  // approval turn's "the approved task will handle it" as someone else's job). Run it once more, told plainly that it
  // is the one doing the work.
  // A webhook's task answers through its extension's own tools, not through send_message, so this check doesn't apply.
  // A request the owner moved to another harness (owner_config executor use, task=this) is done by the new task.
  const handedOver = !!(db.prepare("SELECT json_extract(origin,'$.handedTo') h FROM tasks WHERE id=?").get(w.task_id) as any)?.h;
  if (silent && !scheduled && !handedOver && w.task.mode === 'work' && w.task.approved && !origin.implicit && !origin.cli && !fromHook(origin)
   && !String(w.task.prompt).includes('【已批准·由你执行】')
   && !db.prepare(SENT_MESSAGE_SQL).get(w.task_id)) {
   db.prepare("UPDATE tasks SET status='queued',prompt=?,updated=? WHERE id=?").run(
    `【已批准·由你执行】这条请求${OWNER}已经批准，执行者就是这一轮的你，没有别的任务在做。别说交给谁、别只输出「[静默]」：照请求把事办了，并把结果或接入方式发给发起人。\n\n`+w.task.prompt,
    now(), w.task_id);
   event('progress', '已批准的工作没做事就静默结束，已重新排队并明确由它执行', w.space_id, w.task_id);
   return {ok: true};
  }
  // The quick overheard round handed over: the same message goes to the regular model (never posted as text).
  const handover = !!origin.implicit && !origin.escalated && /^\s*\[转交\]/.test(text);
  if (handover) {
   const title = '旁听转交：' + String(w.task.title).replace(/^旁听：/, '').slice(0, 60);
   void taskCreate(w.space_id, title, w.task.prompt, 'qa', {...origin, escalated: true}, true, w.task.session_key || null)
    .catch(e => event('error', '旁听转交失败：' + String(e?.message).slice(0, 200), w.space_id, w.task_id));
  }
  const placed = woken ? placeWoken(origin, text) : placeReply(origin, text);
  const repeat = !silent && !handover ? alreadySent(w.task_id, placed.origin, placed.body) : null;
  if (repeat) event('progress', `最终答复${repeat}，未再发送`, w.space_id, w.task_id);
  // A webhook's task has no chat: its final answer stays in the task record.
  const hasChat = origin.platform !== 'dashboard' && !origin.cli && !fromHook(origin);
  if (hasChat && !silent && !handover && !repeat) {
   // "已发到群里" with nothing sent anywhere is held for the owner (unbackedClaims), like a leak.
   const hold = unbackedClaims(w.task, placed.body);
   enqueue(placed.origin, placed.body, {taskId: w.task_id, hold});
   setImmediate(() => void deliverOutbox().catch(() => {}));  // final answers pass the same outbound check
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
  // A warm conversation goes on (its prefix is cached; chats.ts coldAndBig rotates a cold, big one when the next
  // message comes); rotateTokens is the hard cap even while warm.
  if (base && (tainted || (Number(b.usage?.contextTokens) || 0) > collabSettings().rotateTokens)) {
   rotateSession(base);
   event('progress', '会话上下文已轮换：保留交接记录，下一条消息使用新上下文', w.space_id, w.task_id);
  }
  event(scheduled ? 'progress' : 'complete', scheduled ? '本轮完成，已安排下次唤醒' : '任务已完成', w.space_id, w.task_id);
  try {
   recordEpisode(w.task_id);
  } catch (e: any) {
   console.error('[memory]', String(e?.message || e).slice(0, 200));
  }
  return {ok: true};
 });

 broker.post('/failure', async (req: any) => {
  const w = worker(req);
  const err = String(req.body?.error || '执行失败');
  // A usage limit, a failed model service or a safeguard refusal: another harness takes the task over, or it reruns
  // after the reset (server/harness.ts handleFailure). Anything else blocks the task and tells the chat once.
  const lastSaid: any = db.prepare(LAST_SAID_SQL).get(w.task_id);
  const handled = handleFailure(w.task, err, String(lastSaid?.text || ''));
  if (handled) {
   const t: any = db.prepare('SELECT next_wake FROM tasks WHERE id=?').get(w.task_id);
   if (t?.next_wake && Date.parse(t.next_wake) - Date.now() >= LONG_MS) setImmediate(() => nudgeChamber('长期唤醒已更新'));
   if (handled === 'takeover') void spaceInit(w.space_id).catch(() => {});
   return {ok: true};
  }
  if (retryRecurring(w.task, err)) return {ok: true};
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=?").run(err.slice(0, 1500), now(), w.task_id);
  const o = JSON.parse(w.task.origin);
  orphanNotices(w.task);
  const askedFromOutside = (o.chatId && !o.implicit) || fromHook(o);
  if (askedFromOutside && !db.prepare("SELECT id FROM outbox WHERE task_id=? AND kind='message'").get(w.task_id)) {
   tellOwnerBlocked(w.task, o, err);
  }
  event('blocked', '任务需要处理', w.space_id, w.task_id);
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
 broker.post('/request', async (req: any) => {
  const w = worker(req);
  const title = String(req.body.title || '待批准请求').slice(0, 150);
  const prompt = String(req.body.prompt || '').slice(0, 60000);
  const origin = JSON.parse(w.task.origin);
  const id = await taskCreate(w.space_id, title, prompt, 'work', origin, false);
  const granted = await startGranted(id, w.space_id);
  if (granted) return {id, approved: true, note: `${OWNER}的预先授权「${granted}」已批准，这项工作已作为新任务开始，不用等他`};
  // The same notice a member's /任务 request gets (inbound.ts), so no request_work task waits unseen.
  if (origin.test) event('cli_message', `测试任务申请批准「${title}」（${id}）。`, w.space_id, w.task_id);
  else announceRequest(id, askerOf(origin), placeOf(origin), `${title}\n${prompt}`, ownerConfig(origin));
  return {id};
 });
 broker.post('/question', async (req: any) => {
  const w = worker(req), id = randomUUID();
  db.prepare('INSERT INTO questions VALUES(?,?,?,?,?)').run(id, w.task_id, JSON.stringify(req.body), null, now());
  event('question', '任务有问题等待你回答', w.space_id, w.task_id);
  announceQuestion(w.task, id, req.body);
  return {id};
 });
 broker.get('/question/:id', async (req: any, reply) => {
  const w = worker(req);
  const q: any = db.prepare('SELECT answer FROM questions WHERE id=? AND task_id=?').get(req.params.id, w.task_id);
  return q || reply.code(404).send({error: '问题不存在'});
 });
}
