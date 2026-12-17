// Every received chat message, from any channel, goes through here: record it, decide what it is (small talk, an
// overheard message, the owner's answer to an approval or question, an owner command, a request) and start the task.
// What a platform can or cannot do (reactions, canned greetings, allow-lists, global groups, typing) comes from its
// Channel (core/channel.ts); nothing here names a platform.
// Entry points: receive (one received message), ambientCollect (buffer an unaddressed group message for an overheard round).
import {appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, event, now, collabSettings} from '../store.ts';
import {AGENT, OWNER} from '../profile.mjs';
import {
 record, chatContext, enqueue, ownerCommand, decide, approvalWords, rejectWords, agentBudgetOk, sessionBase, trivial, trivialKind,
 markHandled, notifyOwner, type Inbound,
} from './collab.ts';
import {taskCreate} from '../tasks/scheduler.ts';
import {announceRequest, answerQuestion, startGranted} from '../broker/desk.ts';
import {decideApproval} from '../access/approvals.ts';
import {choiceKinds} from './choices.ts';
import {globalGroupAllowed, isSupervisor, memberWork} from '../access/index.ts';
import {APPROVAL_CODE, APPROVAL_QUOTED, DECIDE_PLAIN, DECIDE_TASK} from './owner-commands.ts';
import type {Channel, Received} from '../channel.ts';

// The owner's one-line answer to an operation approval: "批准 ab12cd" with the code, or a bare yes/no quoted under the request.
const APPROVAL_NO = /^(拒绝|不同意|驳回|不行|reject|deny|no\b)/i;
// A bare yes/no in a chat (no quote, no code): only these plain words count there; 好 / ok / 可以 are everyday talk.
const TASK_PREFIX = /^\/任务\s+/;

/** The owner's "批准" to requests waiting in this very chat (and thread), or "批准 <task id>" anywhere.
 *  "@Herald 批准" in the thread where the request was made must decide it, not run as a new task and leave it waiting. */
function decideHere(plain: string, origin: any): string | null {
 const byId = plain.match(DECIDE_TASK);
 const yes = !/^(拒绝|驳回|reject)/i.test(plain);
 let rows: any[];
 if (byId) rows = db.prepare("SELECT * FROM tasks WHERE status='awaiting_approval' AND id LIKE ?").all(byId[2].toLowerCase() + '%') as any[];
 else if (DECIDE_PLAIN.test(plain)) rows = db.prepare("SELECT * FROM tasks WHERE status='awaiting_approval' AND json_extract(origin,'$.appId')=? AND json_extract(origin,'$.chatId')=? "
  + "AND coalesce(json_extract(origin,'$.threadId'),'')=? ORDER BY created").all(origin.appId, origin.chatId, origin.threadId || '') as any[];
 else return null;
 if (!rows.length) return null;
 if (rows.length > 1) return `这里有 ${rows.length} 条请求等批准，回「${yes ? '批准' : '拒绝'} 编号」：\n${rows.map(t => `${t.id.slice(0, 8)} ${t.title}`).join('\n')}`;
 decide(rows[0], yes);
 return `${yes ? '已批准' : '已拒绝'}：${rows[0].title}`;
}

/** The owner deciding in a group: an approval is acknowledged in words, a refusal only by the reaction on his message,
 *  so nobody in the group reads "已拒绝" (owner 12-17). */
const quietRefusal = (origin: any, yes: boolean) => !yes && !origin.isPrivate && !!origin.chatId;

const NUDGE_WINDOW_MS = 10 * 60e3;
/** A bare "@Herald" right after the sender's own unaddressed message means "answer that" (otherwise the question goes
 *  unanswered and the mention alone gets an emoji). Returns that message's text, or null. */
function nudged(appId: string, m: Inbound) {
 const bare = !m.text.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/@\S+/g, '').replace(/[\s，。！!？?~～、,.]/g, '').length;
 if (!bare || m.isPrivate) return null;
 const since = new Date(Date.now() - NUDGE_WINDOW_MS).toISOString();
 const prev: any = db.prepare(`SELECT text FROM chat_messages WHERE app_id=? AND chat_id=? AND sender_id=? AND message_id<>? AND addressed=0
  AND created>=? AND coalesce(thread_id,'')=? ORDER BY created DESC LIMIT 1`).get(appId, m.chatId, m.senderId, m.messageId, since, m.threadId || '');
 return prev?.text?.trim() ? prev.text.trim() : null;
}

/** One received message of `channel` for the scene `configSpace` (whose bot config is `config`). */
export async function receive(channel: Channel, configSpace: string, config: any, m: Inbound, x: Received) {
 const c = config;
 if (!m.messageId || !m.chatId) return;
 const {row, fresh, repliedTo} = record(configSpace, c.appId, m, x.self, c.ownerId || '');
 x.recorded?.(row, fresh);
 const ambient = fresh && !m.backfill && !row.addressed && !row.implicit && !m.isPrivate && !m.system && m.senderId !== x.self;
 if (ambient) ambientCollect(configSpace, channel, c, m, row);
 if (!fresh || m.backfill || !(row.addressed || (row.implicit && collabSettings().implicitReplies))) return;
 const implicit = !row.addressed, isOwner = !!c.ownerId && m.senderId === c.ownerId;
 // Platforms where only some people may use the bot (the owner and those he added).
 if (channel.admit && !isOwner && !channel.admit(c, m.senderId)) {
  markHandled(row.id, 'ignored');
  event('collab', `${channel.label}里有未授权的用户发来消息（${m.senderId.slice(0, 8)}…），没有回复`, configSpace);
  return;
 }
 // The supervisor bot's private chat with the owner, and the owner's global-entry groups, run in the private scene.
 const privateEntry = isSupervisor(configSpace, channel.id, c.appId) && m.isPrivate && isOwner && !!c.privateChatId && m.chatId === c.privateChatId;
 const globalGroup = !!channel.globalGroups && !m.isPrivate && globalGroupAllowed(configSpace, channel.id, c, m.chatId);
 const space = privateEntry || globalGroup ? 'private' : configSpace;
 archiveMessage(space, channel, c, m);
 const origin = {
  platform: channel.id, configSpace, appId: c.appId, senderId: m.senderId, senderName: m.senderName, senderType: m.senderType,
  chatId: m.chatId, messageId: m.messageId, threadId: m.threadId || null, isPrivate: m.isPrivate, globalGroup, isOwner, selfId: x.self, ...(x.origin || {}),
 };
 const command = nudged(c.appId, m) || m.text.trim();
 const link = (id: string) => {
  db.prepare('UPDATE chat_messages SET task_id=? WHERE id=?').run(id, row.id);
  if (!implicit) void channel.react?.(c, m.messageId);
 };
 // Small talk (收到/好的, greetings, thanks, another agent's ack or status line): a reaction where the platform has them,
 // else a canned greeting or silence.
 const small = !repliedTo?.ref && !command.startsWith('/') && !x.hasFiles ? trivialKind(command, m.senderType === 'app') : null;
 if (small) {
  if (channel.react) {
   markHandled(row.id, implicit ? 'ignored' : 'reacted');
   const cs = collabSettings();
   if (!implicit) void channel.react(c, m.messageId, small === 'ack' ? cs.okEmoji || 'Get' : cs.socialEmoji || 'OBSESSED');
  }
  else {
   const quick = implicit ? null : channel.greet?.(command, isOwner) || null;
   markHandled(row.id, quick ? 'replied' : 'ignored');
   if (quick) enqueue(origin, quick, {kind: 'notice'});
  }
  return;
 }
 if (implicit) {
  if (m.senderType === 'app' && !agentBudgetOk(c.appId, m.chatId, false)) return;
  const id = await taskCreate(space, '旁听：' + command.replace(/\s+/g, ' ').slice(0, 70), command, 'qa', {...origin, implicit: true}, true);
  link(id);
  return;
 }
 // Replies to Herald's own approval requests and questions route back to the task that asked.
 if (isOwner && repliedTo?.ref && repliedTo.kind === 'ask') {
  try {
   answerQuestion(repliedTo.ref, command);
   enqueue(origin, '已转给任务，它会接着做。', {kind: 'notice'});
  } catch (e: any) { enqueue(origin, e.message, {kind: 'notice'}); }
  markHandled(row.id, 'reacted');
  return;
 }
 if (isOwner && repliedTo?.ref) {
  const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(repliedTo.ref);
  if (t && repliedTo.kind === 'approval' && t.status === 'awaiting_approval' && (approvalWords.test(command) || rejectWords.test(command))) {
   const yes = approvalWords.test(command);
   decide(t, yes);
   if (quietRefusal(origin, yes)) void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   else enqueue(origin, yes ? `已批准：${t.title}` : `已拒绝：${t.title}`, {kind: 'notice'});
   link(t.id);
   return;
  }
  if (t && repliedTo.kind === 'question') {
   const prompt = `本人回复了你此前提出的问题。\n你的问题：${repliedTo.body.slice(0, 2000)}\n本人回复：${command}\n\n请据此继续原任务「${t.title}」：${t.prompt.slice(0, 4000)}`;
   const id = await taskCreate(t.space_id, '本人回复：' + t.title.slice(0, 60), prompt, 'work', JSON.parse(t.origin), true, t.session_key);
   link(id);
   return;
  }
 }
 // The owner's answer to a single-operation approval ("批准 ab12", "拒绝 ab12", or 批准/拒绝 quoted under the request) is
 // recorded here, with no model run: a task handling it used to perform the operation itself and ask again (a loop).
 if (isOwner) {
  // The mention that called Herald ("@Herald 批准"), as a tag or as text.
  const plain = command.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/^@\S+\s+/, '').trim();
  // An extension's kind of owner message (choices.ts): its code, or plain words quoting the message.
  for (const [kind, k] of choiceKinds()) {
   if (!k.answer) continue;
   const hit = plain.match(k.answer.pattern);
   const ref = hit ? hit[1] : repliedTo?.kind === kind && repliedTo.ref && k.answer.quoted.test(plain) ? String(repliedTo.ref) : null;
   if (!ref) continue;
   let reply: string;
   try { reply = k.answer.handle(ref); } catch (e: any) { reply = String(e?.message || e); }
   enqueue(origin, reply, {kind: 'notice'});
   markHandled(row.id, 'reacted');
   void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   return;
  }
  const code = plain.match(APPROVAL_CODE);
  const quoted = repliedTo?.kind === 'opapproval' && repliedTo.ref && APPROVAL_QUOTED.test(plain);
  if (code || quoted) {
   const yes = !APPROVAL_NO.test(plain);
   try {
    const r = decideApproval(code ? code[2] : repliedTo.ref, yes);
    const after = r.followUp ? '\n申请它的任务已经结束，已开一轮接着执行，结果回到原来的对话。' : '';
    if (!quietRefusal(origin, yes)) enqueue(origin, `${yes ? '已批准' : '已拒绝'} ${r.id}：${r.summary.slice(0, 150)}${after}`, {kind: 'notice'});
   } catch (e: any) { enqueue(origin, e.message, {kind: 'notice'}); }
   markHandled(row.id, 'reacted');
   void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   return;
  }
  const said = decideHere(plain, origin);
  if (said) {
   if (!quietRefusal(origin, !/^已拒绝/.test(said))) enqueue(origin, said, {kind: 'notice'});
   markHandled(row.id, 'reacted');
   void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   return;
  }
 }
 if (isOwner && command.startsWith('/')) {
  const reply = ownerCommand(command, {space, origin, sessionBase: sessionBase(space, origin)});
  if (reply) {
   enqueue(origin, reply, {kind: 'notice'});
   return;
  }
 }
 if (m.senderType === 'app' && !agentBudgetOk(c.appId, m.chatId)) {
  budgetDrop(channel, c, m, row, origin, configSpace);
  return;
 }
 const delegated = !isOwner && m.senderType !== 'app' && memberWork(space, m.chatId);
 const continued: any = repliedTo?.task_id && db.prepare('SELECT session_key,space_id FROM tasks WHERE id=?').get(repliedTo.task_id);
 // React on arrival: waiting for the burst window to close first put the "seen" emoji 4–20 s late (12-11…17).
 if (!implicit) void channel.react?.(c, m.messageId);
 const linkOnly = (id: string) => db.prepare('UPDATE chat_messages SET task_id=? WHERE id=?').run(id, row.id);
 const item: BurstItem = {command, origin, link: linkOnly, continued: continued?.space_id === space ? continued.session_key : null};
 burstCollect(`${c.appId}:${m.chatId}:${m.threadId || ''}:${m.senderId}`, item, async (items) => {
  const requested = items.some(i => TASK_PREFIX.test(i.command));
  const work = isOwner || requested || delegated;
  const prompt = items.map(i => i.command.replace(TASK_PREFIX, '')).join('\n\n');
  const last = items[items.length - 1], at = last.origin;
  const sessionKey = items.map(i => i.continued).find(Boolean) || null;
  const id = await taskCreate(
   space, prompt.replace(/\s+/g, ' ').slice(0, 80), prompt, work ? 'work' : 'qa', delegated ? {...at, delegated: true} : at,
   !work || isOwner || delegated, sessionKey,
  );
  for (const i of items) i.link(id);
  channel.typing?.(c, at);
  const granted = work && !isOwner && !delegated ? await startGranted(id, space) : '';
  if (granted) enqueue(at, `按${OWNER}的预先授权「${granted}」直接开始（${id.slice(0, 8)}）。`, {taskId: id, kind: 'notice'});
  if (work && !isOwner && !delegated && !granted) {
   enqueue(at, `已记录请求，等待${OWNER}批准（${id.slice(0, 8)}）。`, {taskId: id, kind: 'notice'});
   const where = chatContext(c.appId, m.chatId, now()).chatName || `${channel.appName}${m.isPrivate ? '私聊' : '群聊'}`;
   const who = `${m.senderName || m.senderId}${m.senderType === 'app' ? '（agent）' : ''}`;
   announceRequest(id, who, where, prompt, {space: configSpace, kind: channel.id, config: c});
  }
 });
}

// Several messages in a row from one person in one chat (a few forwarded messages, a forward and then "处理一下", a file
// and its instructions) become one task: it starts once that person has been quiet in the chat for BURST_QUIET_MS, at
// most BURST_MAX_MS after the first. Owner 12-10: forwarding several messages started a task for each, most of which only
// said they had handed their message to another. Held in memory: a restart in those seconds leaves the messages recorded
// but unanswered, as any message that arrives while the service is down.
const BURST_QUIET_MS = 5000;   // owner 12-17 (was 4 s / 20 s)
const BURST_MAX_MS = 30000;
export type BurstItem = {command: string, origin: any, link: (id: string) => void, continued: string | null};
type Burst = {items: BurstItem[], first: number, timer?: any, start: (items: BurstItem[]) => Promise<void>};
const bursts = new Map<string, Burst>();
export function burstCollect(key: string, item: BurstItem, start: (items: BurstItem[]) => Promise<void>) {
 let b = bursts.get(key);
 if (!b) {
  b = {items: [], first: Date.now(), start};
  bursts.set(key, b);
 }
 b.items.push(item);
 if (b.timer) clearTimeout(b.timer);
 const buf = b;
 const wait = Math.max(0, Math.min(BURST_QUIET_MS, buf.first + BURST_MAX_MS - Date.now()));
 buf.timer = setTimeout(() => {
  if (bursts.get(key) === buf) bursts.delete(key);
  void buf.start(buf.items).catch(e => event('error', '连发消息合并失败：' + String(e?.message).slice(0, 200)));
 }, wait);
}

// Another agent's call over the hourly budget (setting botRepliesPerHour, weighted by cost) is not run: a guard against
// two agents answering each other in a loop. The message gets the reaction; the group hears nothing (12-17: the notice
// in a group read as Herald announcing its own throttle mid-conversation), and the owner one private note per chat an hour,
// so he can raise the limit if the exchange was one he wanted.
const HOUR_MS = 3600e3;
const BUDGET_EVENT = '其他 agent 的连续呼叫已达每小时上限，本条只记录不回复';
function budgetDrop(channel: Channel, c: any, m: Inbound, row: any, origin: any, configSpace: string) {
 const since = new Date(Date.now() - HOUR_MS).toISOString();
 const told = db.prepare("SELECT 1 FROM events WHERE kind='collab' AND message=? AND created>? LIMIT 1").get(`${BUDGET_EVENT}（${m.chatId}）`, since);
 event('collab', `${BUDGET_EVENT}（${m.chatId}）`, configSpace);
 markHandled(row.id, 'budget');
 void channel.react?.(c, m.messageId);
 if (told) return;
 const where = chatContext(c.appId, m.chatId, now()).chatName || m.chatId;
 notifyOwner(`群「${where}」里其他 agent（${m.senderName || m.senderId}）这一小时找 ${AGENT} 的次数到了上限，之后的 agent 消息先不处理，下个小时恢复。群里没有发提示。要放宽就说一声（设置 botRepliesPerHour，现在是 ${collabSettings().botRepliesPerHour}）。`);
}

// Appends the raw message to the scene's daily archive (spaces/<space>/archive/<date>.jsonl).
function archiveMessage(space: string, channel: Channel, c: any, m: Inbound) {
 const archive = join(root, 'spaces', space, 'archive');
 mkdirSync(archive, {recursive: true, mode: 0o700});
 const file = join(archive, now().slice(0, 10) + '.jsonl');
 appendFileSync(file, JSON.stringify({...m, platform: channel.id, appId: c.appId, received: now()}) + '\n', {mode: 0o600});
}

// Ambient listening: group messages that neither @ Herald nor name it are gathered per chat; once the chat has been quiet
// for 90 s (5 min at most) Herald sees them in one overheard round and may add something — by default it stays silent.
// At most one such round per chat every ambientMinutes and ambientDailyMax a day; agents talking among themselves and
// one-word chatter don't start one (they are still in the chat context Herald reads).
const AMBIENT_QUIET_MS = 90e3;
const AMBIENT_MAX_WAIT_MS = 300e3;
const DAY_MS = 864e5;
type Buf = {space: string, channel: Channel, c: any, items: {m: Inbound, rowId: string}[], first: number, timer?: any};
const ambientBuf = new Map<string, Buf>();
export function ambientCollect(configSpace: string, channel: Channel, c: any, m: Inbound, row: any, delay?: number) {
 const s = collabSettings();
 if (!s.implicitReplies || !s.ambientMinutes) return;
 const k = c.appId + ':' + m.chatId;
 let b = ambientBuf.get(k);
 if (!b) {
  b = {space: configSpace, channel, c, items: [], first: Date.now()};
  ambientBuf.set(k, b);
 }
 b.items.push({m, rowId: row.id});
 if (b.timer) clearTimeout(b.timer);
 const buf = b;
 const wait = delay ?? Math.max(0, Math.min(AMBIENT_QUIET_MS, b.first + AMBIENT_MAX_WAIT_MS - Date.now()));
 b.timer = setTimeout(() => {
  if (ambientBuf.get(k) === buf) ambientBuf.delete(k);
  void ambientFire(buf).catch(e => event('error', '旁听合并失败：' + String(e?.message).slice(0, 200)));
 }, wait);
 b.timer.unref?.();
}
async function ambientFire(b: Buf) {
 const s = collabSettings(), c = credential(b.space, b.channel.id);
 if (!c?.enabled || c.appId !== b.c.appId) return;
 const live = b.items.filter(x => !(db.prepare('SELECT task_id FROM chat_messages WHERE id=?').get(x.rowId) as any)?.task_id);
 const humans = live.filter(x => x.m.senderType !== 'app' && x.m.senderId !== c.ownerId && !trivial(x.m.text));
 if (!humans.length) return;
 const chatId = humans[0].m.chatId, since = new Date(Date.now() - DAY_MS).toISOString();
 // A task already working in this chat reads these messages in its context; don't start a second voice beside it.
 if (db.prepare("SELECT 1 FROM tasks WHERE status IN ('queued','running') AND json_extract(origin,'$.chatId')=? LIMIT 1").get(chatId)) return;
 const recent: any = db.prepare("SELECT COUNT(*) n,MAX(created) last FROM tasks WHERE json_extract(origin,'$.chatId')=? AND json_extract(origin,'$.ambient')=1 AND created>?").get(chatId, since);
 if (recent.n >= s.ambientDailyMax) return;
 // No minimum gap between rounds (owner 12-17: when to speak is the model's call); the daily cap stays as a cost backstop.
 const last = humans[humans.length - 1].m;
 const globalGroup = !!b.channel.globalGroups && globalGroupAllowed(b.space, b.channel.id, c, chatId);
 const space = globalGroup ? 'private' : b.space;
 // msgTime: platforms with a reply window (QQ) need the message time to know whether a passive reply is still allowed.
 const origin = {
  platform: b.channel.id, msgTime: last.created, configSpace: b.space, appId: c.appId, senderId: last.senderId, senderName: last.senderName,
  senderType: last.senderType, chatId, messageId: last.messageId, threadId: last.threadId || null, isPrivate: false, globalGroup,
  isOwner: last.senderId === c.ownerId, implicit: true, ambient: true,
 };
 const lines = live.map(x => {
  const tags = `${x.m.senderType === 'app' ? '〔agent〕' : ''}${x.m.threadId ? '〔话题〕' : ''}`;
  return `- ${x.m.senderName || x.m.senderId}${tags}：${x.m.text.replace(/\s+/g, ' ').slice(0, 300)}`;
 }).join('\n');
 const id = await taskCreate(space, '旁听：' + last.text.replace(/\s+/g, ' ').slice(0, 60), `群里刚才这几条没有 @ 你、也没提到你：\n${lines}`, 'qa', origin, true);
 for (const x of live) db.prepare('UPDATE chat_messages SET task_id=? WHERE id=? AND task_id IS NULL').run(id, x.rowId);
}
