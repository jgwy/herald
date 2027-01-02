import {groupQuietUntil} from '../quiet-hours.ts';
// Inbound message admission helpers: trivial-ack checks, nudge resolution, approval decisions, burst & ambient batching.
import {t as tr, getLocale, localeForOrigin, withLocale} from '../../i18n/server.ts';
import {appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, event, now, collabSettings} from '../../store.ts';
import {chatAdmission} from '../../team/policy.ts';
import {AGENT, IS_TEAM} from '../../profile.mjs';
import {chatContext, decide, effectiveBotBudget, isIgnoredSender, markHandled, notifyOwner, trivial, type Inbound} from '../collab.ts';
import {taskCreate} from '../../tasks/scheduler.ts';
import {globalGroupAllowed} from '../../access/index.ts';
import {DECIDE_PLAIN, DECIDE_TASK, type StopScope} from '../owner-commands.ts';
import type {Channel} from '../../channel.ts';

/** Owner's "批准" to requests waiting in this chat/thread, or "批准 <task id>" anywhere. */
export function decideHere(plain: string, origin: any): {message:string;rejected:boolean} | null {
 const byId = plain.match(DECIDE_TASK);
 const answer = byId || plain.match(DECIDE_PLAIN);
 if (!answer) return null;
 const yes = /^(批准|同意|approve)$/i.test(answer[1]);
 let rows: any[];
 if (byId) rows = db.prepare("SELECT * FROM tasks WHERE status='awaiting_approval' AND id LIKE ?").all(byId[2].toLowerCase() + '%') as any[];
 else if (DECIDE_PLAIN.test(plain)) rows = db.prepare("SELECT * FROM tasks WHERE status='awaiting_approval' AND json_extract(origin,'$.appId')=? AND json_extract(origin,'$.chatId')=? "
  + "AND coalesce(json_extract(origin,'$.threadId'),'')=? ORDER BY created").all(origin.appId, origin.chatId, origin.threadId || '') as any[];
 else return null;
 if (!rows.length) return null;
 if (rows.length > 1) return {rejected:false,message:getLocale()==='en'
  ? `${rows.length} requests are pending. Reply with “${yes?'approve':'reject'} ID”.\n${rows.map(t=>`${t.id.slice(0,8)} ${t.title}`).join('\n')}`
  : `这里有 ${rows.length} 条请求等批准，回「${yes ? '批准' : '拒绝'} 编号」：\n${rows.map(t => `${t.id.slice(0, 8)} ${t.title}`).join('\n')}`};
 decide(rows[0], yes);
 return {rejected:!yes,message:(yes?tr('Approved: ','已批准：'):tr('Rejected: ','已拒绝：'))+rows[0].title};
}

/** Owner refusal in a group is acknowledged only by reaction so nobody else sees "已拒绝". */
export const quietRefusal = (origin: any, yes: boolean) => !yes && !origin.isPrivate && !!origin.chatId;

const NUDGE_WINDOW_MS = 10 * 60e3;

/** A bare "@Bot" right after the sender's own unaddressed message refers to that message. */
export function nudged(appId: string, m: Inbound) {
 const bare = !m.text.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/@\S+/g, '').replace(/[\s，。！!？?~～、,.]/g, '').length;
 if (!bare || m.isPrivate) return null;
 const since = new Date(Date.now() - NUDGE_WINDOW_MS).toISOString();
 const prev: any = db.prepare(`SELECT text FROM chat_messages WHERE app_id=? AND chat_id=? AND sender_id=? AND message_id<>? AND handled IS NOT 'denied' AND addressed=0
  AND created>=? AND coalesce(thread_id,'')=? ORDER BY created DESC LIMIT 1`).get(appId, m.chatId, m.senderId, m.messageId, since, m.threadId || '');
 return prev?.text?.trim() ? prev.text.trim() : null;
}

const THANKS_ONLY_RE = /^(?:谢谢|谢啦|多谢|感谢|辛苦了?|thanks|thank\s*you|thx|ty)[！!。~～\s]*$/i;
const GREETING_START_RE = /^(?:你好|您好|hi|hello|hey|good\s*(?:morning|afternoon|evening|night)|嗨|哈喽|在吗|在不在|在么|早|早上好|早安|午安|晚上好|晚安)/i;
const BOT_QUESTION_RE = /[？?]|要不要|是否|需要吗|可以吗|行吗|回复|确认|告诉我|\b(?:please reply|confirm|tell me)\b/i;
const QUESTION_WINDOW_MS = 15 * 60e3;
const REACTED_BYPASS_MS = 10 * 60e3;

/** Bypass reaction-swallowing when the message is likely a real reply, card tap, greeting, or retry after a swallow. */
export function shouldBypassTrivialAck(c: any, m: Inbound, command: string, small: 'ack' | 'social', repliedTo: any, selfId: string): boolean {
 if (String(m.messageId || '').startsWith('cardtap-')) return true;
 const stripped = command.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/^@\S+\s*/g, '').trim();
 if (repliedTo && !THANKS_ONLY_RE.test(stripped)) return true;
 const explicitCall = m.isPrivate || m.mentions.includes(selfId);
 if (explicitCall && small === 'social' && GREETING_START_RE.test(stripped)) return true;
 if (explicitCall && c?.appId) {
  const qSince = new Date(Date.now() - QUESTION_WINDOW_MS).toISOString();
  const prevOut: any = db.prepare(`SELECT body FROM outbox WHERE status='sent' AND json_extract(origin,'$.appId')=?
   AND json_extract(origin,'$.chatId')=? AND coalesce(json_extract(origin,'$.threadId'),'')=? AND created>=?
   ORDER BY created DESC LIMIT 1`).get(c.appId, m.chatId, m.threadId || '', qSince);
  if (prevOut && BOT_QUESTION_RE.test(String(prevOut.body || ''))) return true;
 }
 if (c?.appId && m.senderId) {
  const rSince = new Date(Date.now() - REACTED_BYPASS_MS).toISOString();
  const prevReacted = db.prepare(`SELECT 1 FROM chat_messages WHERE app_id=? AND chat_id=? AND sender_id=?
   AND message_id<>? AND handled='reacted' AND created>=? LIMIT 1`).get(c.appId, m.chatId, m.senderId, m.messageId, rSince);
  if (prevReacted) return true;
 }
 return false;
}

const BURST_QUIET_MS = 5000;
const BURST_MAX_MS = 30000;
export type BurstItem = {command: string, origin: any, link: (id: string) => void, continued: string | null, rowId?: string};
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
  void buf.start(buf.items).catch(e => event('error', tr('Could not combine messages: ','连发消息合并失败：') + String(e?.message).slice(0, 200)));
 }, wait);
}

/** Flushes all buffered burst messages immediately (e.g. during graceful shutdown). */
export async function flushInbound() {
 const pending = [...bursts.entries()];
 bursts.clear();
 await Promise.allSettled(pending.map(async ([, buf]) => {
  if (buf.timer) clearTimeout(buf.timer);
  try { await buf.start(buf.items); }
  catch (e: any) { event('error', tr('Could not flush messages: ','连发消息刷出失败：') + String(e?.message).slice(0, 200)); }
 }));
}

/** Drops buffered burst and ambient messages before task creation (used by owner emergency /stop). */
export function cancelPendingInbound(scope:StopScope):number {
 const matches=(origin:any)=>scope.all||(!!scope.chatId&&origin.chatId===scope.chatId
  &&(!scope.appId||origin.appId===scope.appId)&&(!scope.platform||origin.platform===scope.platform)
  &&(!scope.threadId||origin.threadId===scope.threadId));
 let cancelled=0;
 // Bursts share one sender, application, conversation and thread.
 for(const [key,buf] of bursts){
  if(!matches(buf.items[0].origin))continue;
  clearTimeout(buf.timer);
  bursts.delete(key);
  for(const item of buf.items){
   if(item.rowId)markHandled(item.rowId,'cancelled');
   cancelled++;
  }
 }
 // Ambient observations share a chat buffer. Only direct instructions count in the acknowledgement.
 for(const [key,buf] of ambientBuf){
  buf.items=buf.items.filter(item=>{
   if(!matches({...item.m,appId:buf.c?.appId,platform:buf.channel.id}))return true;
   markHandled(item.rowId,'cancelled');
   return false;
  });
  if(!buf.items.length){
   clearTimeout(buf.timer);
   ambientBuf.delete(key);
  }
 }
 return cancelled;
}

const HOUR_MS = 3600e3;
const BUDGET_EVENT = '其他 agent 的连续呼叫已达每小时上限，本条只记录不回复';
const BUDGET_EVENT_EN = 'Hourly limit for agent requests reached. Message recorded without replying.';

export function budgetDrop(channel: Channel, c: any, m: Inbound, row: any, configSpace: string) {
 const since = new Date(Date.now() - HOUR_MS).toISOString();
 const zh = `${BUDGET_EVENT}（${m.chatId}）`, en = `${BUDGET_EVENT_EN} (${m.chatId})`;
 const told = db.prepare("SELECT 1 FROM events WHERE kind='collab' AND message IN (?,?) AND created>? LIMIT 1").get(zh,en,since);
 event('collab',tr(en,zh),configSpace);
 markHandled(row.id, 'budget');
 if (!groupQuietUntil(m)) void channel.react?.(c, m.messageId);
 if (told) return;
 const where = chatContext(c.appId, m.chatId, now()).chatName || m.chatId;
 const limit = effectiveBotBudget(m.chatId) ?? collabSettings().botRepliesPerHour;
 const ownerLocale=localeForOrigin({ownerDM:true,isPrivate:true},configSpace);
 notifyOwner(ownerLocale==='en' ? `The agent ${m.senderName||m.senderId} reached the hourly limit of ${limit} calls to ${AGENT} in “${where}”. Agent replies resume next hour. No notice was sent to the group. You can adjust botRepliesPerHour or chatBotBudgets.` : `群「${where}」里其他 agent（${m.senderName || m.senderId}）这一小时找 ${AGENT} 的次数到了上限，之后的 agent 消息先不处理，下个小时恢复。群里没有发提示。要放宽就说一声（设置 botRepliesPerHour 或 chatBotBudgets，现在是 ${limit}）。`, {space: configSpace, platform: channel.id});
}

export function archiveMessage(space: string, channel: Channel, c: any, m: Inbound) {
 const archive = join(root, 'spaces', space, 'archive');
 mkdirSync(archive, {recursive: true, mode: 0o700});
 const file = join(archive, now().slice(0, 10) + '.jsonl');
 appendFileSync(file, JSON.stringify({...m, platform: channel.id, appId: c.appId, received: now()}) + '\n', {mode: 0o600});
}

const AMBIENT_QUIET_MS = 60e3;
const AMBIENT_MAX_WAIT_MS = 240e3;
const DAY_MS = 864e5;
type AmbientItem = {m: Inbound, rowId: string, admission?: ReturnType<typeof chatAdmission>};
type Buf = {space: string, channel: Channel, c: any, items: AmbientItem[], first: number, timer?: any};
const ambientBuf = new Map<string, Buf>();

// Ambient messages can wait several minutes. Check the same binding when
// collecting and flushing so revocation also removes a pending observation.
function ambientMember(space: string, channel: Channel, c: any, m: Inbound) {
 if (!IS_TEAM || m.senderType === 'app' || m.senderId === c.ownerId) return undefined;
 try {
  return chatAdmission(space, {platform: channel.id, appId: c.appId, senderId: m.senderId});
 } catch (error: any) {
  if (error.statusCode === 403) return null;
  throw error;
 }
}

export function ambientCollect(configSpace: string, channel: Channel, c: any, m: Inbound, row: any, delay?: number) {
 const s = collabSettings();
 if (!s.implicitReplies || !s.ambientMinutes) return;
 const admission = ambientMember(configSpace, channel, c, m);
 if (admission === null) { markHandled(row.id,'denied'); return; }
 const k = JSON.stringify([configSpace,channel.id,c.appId,m.chatId]);
 let b = ambientBuf.get(k);
 if (!b) {
  b = {space: configSpace, channel, c, items: [], first: Date.now()};
  ambientBuf.set(k, b);
 }
 b.items.push({m, rowId: row.id, admission});
 if (b.timer) clearTimeout(b.timer);
 const buf = b;
 const wait = delay ?? Math.max(0, Math.min(AMBIENT_QUIET_MS, b.first + AMBIENT_MAX_WAIT_MS - Date.now()));
 b.timer = setTimeout(() => {
  if (ambientBuf.get(k) === buf) ambientBuf.delete(k);
  void ambientFire(buf).catch(e => event('error', tr('Could not combine group messages:','旁听合并失败：') + String(e?.message).slice(0, 200)));
 }, wait);
 b.timer.unref?.();
}

async function ambientFire(b: Buf) {
 const s = collabSettings(), c = credential(b.space, b.channel.id);
 if (!c?.enabled || c.appId !== b.c.appId) return;
 const lookup = db.prepare('SELECT task_id FROM chat_messages WHERE id=?');
 const live = b.items.filter(x => {
  if (lookup.get(x.rowId)?.task_id) return false;
  if (x.m.senderId !== c.ownerId && isIgnoredSender(x.m.senderId)) {
   markHandled(x.rowId, 'ignored');
   return false;
  }
  const current = ambientMember(b.space, b.channel, c, x.m);
  if (current === null || current?.userId !== x.admission?.userId || current?.delegated !== x.admission?.delegated ||
      (b.channel.admit && x.m.senderId !== c.ownerId && !b.channel.admit(c,x.m.senderId,x.m))) {
   markHandled(x.rowId,'denied');
   return false;
  }
  return true;
 });
 const humans = live.filter(x => x.m.senderType !== 'app' && x.m.senderId !== c.ownerId && !trivial(x.m.text));
 if (!humans.length) return;
 const chatId = humans[0].m.chatId, since = new Date(Date.now() - DAY_MS).toISOString();
 if (db.prepare("SELECT 1 FROM tasks WHERE status IN ('queued','running') AND json_extract(origin,'$.chatId')=? LIMIT 1").get(chatId)) return;
 const recent: any = db.prepare("SELECT COUNT(*) n,MAX(created) last FROM tasks WHERE json_extract(origin,'$.chatId')=? AND json_extract(origin,'$.ambient')=1 AND created>?").get(chatId, since);
 if (recent.n >= s.ambientDailyMax) return;
 if (recent.last && Date.now() - Date.parse(recent.last) < s.ambientMinutes * 60e3) return;
 const {m: last, admission} = humans[humans.length - 1];
 const globalGroup = !!b.channel.globalGroups && globalGroupAllowed(b.space, b.channel.id, c, chatId);
 const space = globalGroup ? 'private' : b.space;
 const origin = {
  platform: b.channel.id, msgTime: last.created, configSpace: b.space, appId: c.appId, senderId: last.senderId, senderName: last.senderName,
  senderType: last.senderType, chatId, messageId: last.messageId, threadId: last.threadId || null, isPrivate: false, globalGroup,
  ...(admission ? {teamAdmission: admission.delegated ? 'delegated' : 'review', teamUserId: admission.userId} : {}),
  isOwner: last.senderId === c.ownerId, implicit: true, ambient: true,
 };
 const locale=localeForOrigin(origin,b.space),en=locale==='en';
 const lines = live.map(x => {
  const tags = en ? (x.m.senderType==='app'?' [agent]':'')+(x.m.threadId?' [thread]':'') : `${x.m.senderType === 'app' ? '〔agent〕' : ''}${x.m.threadId ? '〔话题〕' : ''}`;
  return `- ${x.m.senderName || x.m.senderId}${tags}${en?': ':'：'}${x.m.text.replace(/\s+/g, ' ').slice(0, 300)}`;
 }).join('\n');
 const id = await withLocale(locale,()=>taskCreate(space, (en?'Listening: ':'旁听：') + last.text.replace(/\s+/g, ' ').slice(0, 60), en ? `Recent group messages that did not address or mention you:\n${lines}` : `群里刚才这几条没有 @ 你、也没提到你：\n${lines}`, 'qa', origin, true));
 for (const x of live) db.prepare('UPDATE chat_messages SET task_id=? WHERE id=? AND task_id IS NULL').run(id, x.rowId);
}
