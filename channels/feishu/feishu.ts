// Feishu specifics of receiving: message content parsing, which receive scopes the app has (events vs polling), the
// graded catch-up poll with its hourly budget, and the bot's own identity per app.
//
// Entry points: contentText (message content → text), pollChats (the catch-up / fallback poll, run on a timer by
// channel.ts), appScopes / feishuReceive (scope check and the config view's receive panel), isP2P, botMeta.
import {t as tr} from '../../core/sdk.ts';
import {db, credential, event, getSetting, now, AGENT, localIso, tzOffset, registerChat, profile, type Inbound} from '../../core/sdk.ts';
import {runLark} from './lark.ts';
const H = 36e5, M = 60e3, DAY = 864e5;

// ---------- message content ----------

/** One element of a rich-text (post) line. */
function postElement(el: any) {
 if (el.tag === 'text' || el.tag === 'md') return el.text;
 if (el.tag === 'a') return `[${el.text || el.href}](${el.href})`;
 if (el.tag === 'at') return '@' + (el.user_name || el.user_id);
 if (el.tag === 'img') return `[图片 ${el.image_key || ''}]`;
 if (el.tag === 'media') return '[视频]';
 if (el.tag === 'code_block') return '\n```\n' + (el.text || '') + '\n```\n';
 return el.text || '';
}
/** The text of a card: every distinct content/text/title string in it. */
function cardText(c: any) {
 const parts: string[] = [];
 const walk = (v: any) => {
  if (typeof v === 'string') return;
  if (Array.isArray(v)) return v.forEach(walk);
  if (v && typeof v === 'object') {
   for (const k of ['content', 'text', 'title']) if (typeof v[k] === 'string' && v[k].trim()) parts.push(v[k]);
   for (const x of Object.values(v)) if (typeof x === 'object') walk(x);
  }
 };
 walk(c);
 return '[卡片] ' + [...new Set(parts)].join('\n').slice(0, 6000);
}
const PLACEHOLDERS: Record<string, string> = {
 audio: '[语音]', media: '[视频]', sticker: '[表情]', share_chat: '[群名片]', share_user: '[个人名片]', merge_forward: '[合并转发消息]', system: '[系统消息]',
};

/** Extracts {open_id -> display name} pairs from Feishu mention objects. */
export function extractMentionNames(mentions: any[]): Record<string, string> {
 const names: Record<string, string> = {};
 for (const m of mentions || []) {
  const id = typeof m?.id === 'string' ? m.id : m?.id?.open_id;
  const name = typeof m?.name === 'string' ? m.name.trim() : '';
  if (id && name && name !== id && id !== 'all') names[id] = name;
 }
 return names;
}

const CACHE_MENTION_AGENT = "INSERT INTO agents(app_id,open_id,name,kind,seen,messages) VALUES(?,?,?,'agent',?,0) "
 + "ON CONFLICT(app_id,open_id) DO UPDATE SET name=excluded.name,seen=excluded.seen "
 + "WHERE excluded.name!='' AND excluded.name!=open_id";

/** Persists discovered Feishu mention names into the agents cache for a known appId. */
export function cacheFeishuMentions(appId: string, mentions: any[], seen = now()) {
 const pairs = extractMentionNames(mentions);
 const entries = Object.entries(pairs);
 if (!entries.length) return;
 const ownId = botMeta.get(appId)?.openId || '';
 const stmt = db.prepare(CACHE_MENTION_AGENT);
 for (const [id, name] of entries) {
  if (id && id !== ownId) stmt.run(appId, id, name, seen);
 }
}

function learnEventMentions(mentions: any[]) {
 const entries = Object.entries(extractMentionNames(mentions));
 if (!entries.length) return;
 try {
  if (botMeta.size === 1) {
   const [[appId, meta]] = botMeta.entries();
   const stmt = db.prepare(CACHE_MENTION_AGENT);
   const seen = now();
   for (const [id, name] of entries) if (id !== meta.openId) stmt.run(appId, id, name, seen);
   return;
  }
  const findApp = db.prepare('SELECT DISTINCT app_id FROM chat_messages WHERE sender_id=? LIMIT 2');
  const stmt = db.prepare(CACHE_MENTION_AGENT);
  const seen = now();
  for (const [id, name] of entries) {
   const rows = findApp.all(id) as {app_id: string}[];
   if (rows.length === 1 && id !== botMeta.get(rows[0].app_id)?.openId) {
    stmt.run(rows[0].app_id, id, name, seen);
   }
  }
 } catch { /* ignore when DB is not initialized in standalone parser tests */ }
}

export function contentText(type: string, raw: any, mentions: any[] = []) {
 if (mentions?.length) learnEventMentions(mentions);
 let c: any = raw;
 if (typeof raw === 'string') {
  try { c = JSON.parse(raw); } catch { return named(raw, mentions); }
 }
 if (type === 'text') return named(String(c.text || ''), mentions);
 if (type === 'post') {
  const body = c.zh_cn || c.en_us || c.ja_jp || c;
  const postMentions: any[] = [];
  for (const line of body.content || []) {
   for (const el of line || []) {
    if (el?.tag === 'at' && el.user_id && el.user_name) postMentions.push({id: el.user_id, name: el.user_name});
   }
  }
  if (postMentions.length) learnEventMentions(postMentions);
  const lines = [body.title, ...(body.content || []).map((line: any[]) => line.map(postElement).join(''))].filter(Boolean);
  return named(lines.join('\n'), mentions);
 }
 if (type === 'interactive') return cardText(c);
 const byType: any = {image: `[图片 ${c.image_key || ''}]`, file: `[文件 ${c.file_name || ''} ${c.file_key || ''}]`, ...PLACEHOLDERS};
 return byType[type] || `[${type}]`;
}
/** Replaces mention keys (@_user_1) with the people's names. */
function named(text: string, mentions: any[]) {
 for (const m of mentions || []) if (m?.key) text = text.split(m.key).join('@' + (m.name || m.id?.open_id || m.id));
 return text.trim();
}
// Every inbound message checks whether it continues a topic thread Herald answered in; images are looked up by message id.
db.exec('CREATE INDEX IF NOT EXISTS chat_messages_thread ON chat_messages(thread_id); CREATE INDEX IF NOT EXISTS chat_messages_message ON chat_messages(app_id,message_id)');
const mentionIds = (mentions: any[]) => (mentions || []).map((m: any) => typeof m.id === 'string' ? m.id : m.id?.open_id).filter(Boolean);

export const isP2P = (appId: string, chatId: string) =>
 (db.prepare('SELECT kind FROM chats WHERE app_id=? AND chat_id=?').get(appId, chatId) as any)?.kind === 'p2p';

// ---------- receive scopes ----------

// How group messages reach Herald. Feishu pushes them as events (free: events don't count against the tenant's monthly API
// quota, 1M calls on the free plan, shared by every app). What gets pushed depends on the app's receive scopes: people's
// messages with im:message.group_msg, other bots' ones only with the include_bot scope. A space whose app has it is fed by
// events alone; the only read is one catch-up per chat after a restart (events sent while the connection was down).
// A space without it falls back to reading chats and topics with the owner's user identity (graded, capped per hour).
// Polling many busy topics can use up most of a tenant's monthly API calls.
export const RECEIVE_SCOPES = ['im:message.group_msg.include_bot:read', 'im:message.group_msg', 'im:message.group_at_msg.include_bot:readonly', 'im:message.p2p_msg:readonly'];
export const BOT_SCOPE = 'im:message.group_msg.include_bot:read';
// Scopes Herald uses; the Feishu card lists the missing ones with one link to request them.
export const WANTED_SCOPES: {scope: string, why: string, alt?: string[]}[] = [
 {scope: BOT_SCOPE, get why(){return tr('Receive all group messages, including messages from bots, without polling','接收群里所有消息（含其他机器人），不再主动读取');}},
 {scope: 'im:message.group_msg', get why(){return tr('Receive all messages from people in groups','接收群里真人的所有消息');}},
 {scope: 'im:message.group_at_msg.include_bot:readonly', get why(){return tr('Receive mentions of {agent} from other bots','接收其他机器人 @ {agent} 的消息',{agent:AGENT});}},
 {scope: 'im:message.p2p_msg:readonly', get why(){return tr('Receive direct messages','接收私聊消息');}},
 {scope: 'im:message:readonly', get why(){return tr('Read messages and receive recall events','读消息、接收撤回事件');}},
 {scope: 'im:message:send_as_bot', get why(){return tr('Send messages as the bot','以机器人身份发消息');}},
 {scope: 'im:message:update', get why(){return tr('Edit sent messages','编辑已发的消息');}},
 {scope: 'im:message.reactions:read', get why(){return tr('Read reactions','读表情回复');}},
 {scope: 'im:message.reactions:write_only', get why(){return tr('Acknowledge messages with a reaction','点表情回执');}},
 {scope: 'im:resource', get why(){return tr('Send and receive images and files','收发图片和文件');}},
 {scope: 'im:chat:readonly', get why(){return tr('Read group details and receive rename and disband events','读群信息、接收改名和解散事件');}, alt: ['im:chat:read', 'im:chat']},
 {scope: 'im:chat.members:bot_access', get why(){return tr('Receive bot membership events','接收机器人进群、退群事件');}},
 {scope: 'im:chat.members:read', get why(){return tr('Read group members','读群成员');}},
 {scope: 'cardkit:card:write', get why(){return tr('Send and update cards','发送和更新卡片');}},
];
type ScopeCheck = {at: number, granted: string[] | null, error?: string, user?: {app: string[], token: string[], notInLogin: string[]}};
const scopeCache = new Map<string, ScopeCheck>();
/** The app-info API counts against the quota, so the scope check runs at most twice a day. */
const SCOPE_CHECK_TTL_MS = 12 * H;
/** Scope names granted in an app-info response, wherever they appear in it. */
function grantedScopes(data: any) {
 const names = new Set<string>();
 const walk = (x: any) => {
  if (Array.isArray(x)) x.forEach(walk);
  else if (x && typeof x === 'object') {
   const n = x.scope_name || x.scope;
   const st = x.grant_status ?? x.status;
   if (typeof n === 'string' && (st === undefined || st === 1 || st === 'granted' || st === true)) names.add(n);
   Object.values(x).forEach(walk);
  }
  else if (typeof x === 'string' && /^[a-z_]+:[\w.:]+$/.test(x)) names.add(x);
 };
 walk(data);
 return names;
}
// The bot's enabled scopes (a failed check counts as "not granted").
export async function appScopes(space: string, force = false) {
 // GET application/v6/applications/:id — counts against the quota, so twice a day.
 const hit = scopeCache.get(space);
 if (hit && !force && Date.now() - hit.at < SCOPE_CHECK_TTL_MS) return hit;
 // lark-cli auth scopes lists the user login's scopes only; the bot's own come from the app-info API (needs
 // application:application:self_manage or admin:app.info:readonly — without it only received bot events tell).
 const appId = credential(space, 'feishu')?.appId;
 const r: any = await runLark(space, ['api', 'GET', `/open-apis/application/v6/applications/${appId}`, '--params', '{"lang":"zh_cn"}', '--as', 'bot'])
  .catch((e: any) => ({ok: false, diagnostic: e.message}));
 const names = r?.ok ? grantedScopes(r.data ?? r) : new Set<string>();
 const v: ScopeCheck = {
  at: Date.now(),
  granted: r?.ok ? [...names] : null,
  error: r?.ok ? undefined : String(r?.error?.message || r?.diagnostic || tr('Read failed','读取失败')).slice(0, 200),
 };
 console.log('[feishu scopes]', space, v.granted ? `missing: ${missingScopes([...names]).map(x => x.scope).join(',') || 'none'}` : v.error);
 // User identity (the owner's login, used for chats the bot isn't in, docs and search): what the app enables for users vs
 // what the saved login actually holds.
 const us: any = await runLark(space, ['auth', 'scopes']).catch(() => null);
 const st: any = await runLark(space, ['auth', 'status', '--json']).catch(() => null);
 const appUser: string[] = us?.userScopes || us?.data?.userScopes || [];
 const tok = String((st?.data ?? st)?.identities?.user?.scope || '').split(/\s+/).filter(Boolean);
 v.user = {app: appUser, token: tok, notInLogin: appUser.filter(x => !tok.includes(x))};
 scopeCache.set(space, v);
 return v;
}
// Also proven by use: another bot's message arrived as an event in the last 7 days (the scope check can miss a renamed scope).
// User-identity scopes another space's app enables but this one doesn't (the four apps should do the same things).
export const userScopesElsewhere = (space: string) => {
 const mine = scopeCache.get(space)?.user?.app;
 if (!mine) return [];
 const all = new Set<string>();
 for (const [k, v] of scopeCache) if (k !== space) for (const x of v.user?.app || []) all.add(x);
 return [...all].filter(x => !mine.includes(x)).sort();
};
export const missingScopes = (granted: string[]) => WANTED_SCOPES.filter(x => ![x.scope, ...(x.alt || [])].some(n => granted.includes(n)));
export function eventsOnly(space: string) {
 if (scopeCache.get(space)?.granted?.some(x => x.startsWith('im:message.group_msg.include_bot'))) return true;
 // Until the bot's own open_id is known its replies can't be told from another bot's: assume nothing came by event.
 const appId = credential(space, 'feishu')?.appId, own = ownBotId(space);
 if (!appId || !own) return false;
 return !!db.prepare(OTHER_BOT_EVENT_SQL).get(space, appId, own, OWN_PLACEHOLDER_ID, new Date(Date.now() - 7 * DAY).toISOString());
}
// Another bot's message that arrived as an event on this space's Feishu app (other connectors, e.g. WeChat, record their
// own replies in the same space): not this bot, by its open_id or the placeholder id used before that was known.
const OTHER_BOT_EVENT_SQL = "SELECT 1 FROM chat_messages m WHERE m.space_id=? AND m.app_id=? AND m.source='event' AND m.sender_type='app' "
 + "AND m.sender_id NOT IN (?,?) AND m.created>? LIMIT 1";
/** The sender id the channel records for its own messages before the bot's open_id is known (channel.ts). */
const OWN_PLACEHOLDER_ID = 'herald';
/** This space's own bot open_id, as the channel last looked it up (settings.botIdentity, keyed by app id). */
const ownBotId = (space: string) => String((getSetting('botIdentity', {}) as any)[credential(space, 'feishu')?.appId]?.openId || '');

// ---------- polling ----------

let polling = false;
const THREAD_DAYS = 3, THREADS_PER_PASS = 12, THREAD_READ_MAX = 5000, threadRead = new Map<string, number>(), caughtUp = new Set<string>();
function markThreadRead(threadId: string, at: number) {
 if (threadRead.has(threadId)) threadRead.delete(threadId);
 threadRead.set(threadId, at);
 while (threadRead.size > THREAD_READ_MAX) {
  const oldest = threadRead.keys().next().value;
  if (oldest === undefined) break;
  threadRead.delete(oldest);
 }
}
function pollEnabled(): boolean {
 const env = process.env.HERALD_FEISHU_POLL;
 if (env === '0') return false;
 if (env === '1') return true;
 const p = profile as any;
 if (p?.feishu?.poll === false) return false;
 if (p?.mode === 'team' || p?.IS_TEAM === true || process.env.HERALD_MODE === 'team') return false;
 return true;
}
const POLL_BUDGET = 600, pollCalls = new Map<string, number[]>();
/** Counts one read against the space's hourly budget; returns the reads in the last hour. */
const pollSpend = (space: string) => {
 const t = Date.now(), a = (pollCalls.get(space) || []).filter(x => t - x < H);
 a.push(t);
 pollCalls.set(space, a);
 return a.length;
};
const overBudget = (space: string) => (pollCalls.get(space) || []).filter(x => Date.now() - x < H).length >= POLL_BUDGET;
let budgetWarned = '';
const feedMode = new Map<string, boolean>();
/** Chat list re-read interval: daily when events keep it current, every 30 minutes otherwise. */
const relistAfter = (pushed: boolean) => pushed ? 24 * H : 30 * M;
/** First read of a chat goes back 6 hours; later reads start 2 minutes before the cursor (late arrivals). */
const FIRST_READ_BACK_MS = 6 * H, CURSOR_OVERLAP_MS = 120000;
/** Messages older than this when first read are backfill (context only, not answered): chats 15 min, topics 30 min. */
const CHAT_BACKFILL_MS = 15 * M, THREAD_BACKFILL_MS = 30 * M;

type OnPolled = (space: string, c: any, m: Inbound, meta: any) => Promise<void>;

/** A polled message as an inbound message. */
export function polledMessage(x: any, chatId: string, created: string, threadId: string | null, backfill: boolean) {
 const s = x.sender || {};
 const senderId = s.sender_type === 'app' ? (s.open_bot_id || s.id) : s.id;
 const mentionNames = extractMentionNames(x.mentions);
 return {
  messageId: x.message_id, chatId, senderId, senderName: s.name || '', senderType: s.sender_type === 'app' ? 'app' : s.sender_type || 'user',
  text: String(x.content || '').trim() || `[${x.msg_type}]`, mentions: mentionIds(x.mentions),
  ...(Object.keys(mentionNames).length ? {mentionNames} : {}),
  replyTo: x.reply_to || null, threadId,
  created, isPrivate: false, source: 'poll', system: x.msg_type === 'system', backfill,
 } as Inbound;
}
/** Without pushed events, a chat quiet for an hour is read every 3 minutes, quiet for 6 hours every 5, instead of every pass.
 *  A chat whose last poll failed with an authorization / missing_scope error backs off for 6 hours instead of burning quota. */
function chatResting(ch: any) {
 const since = ch.polled ? Date.now() - Date.parse(ch.polled) : Infinity;
 if (ch.poll_error && /missing_scope|authorization|app_scope_not_applied|99991672/i.test(String(ch.poll_error)) && since < 6 * H) {
  return true;
 }
 const quietFor = ch.last_message ? Date.now() - Date.parse(ch.last_message) : 0;
 return quietFor > 6 * H && since < 5 * M || quietFor > H && since < 3 * M;
}
// How often by the topic's last message: Herald's own topics every pass for the first hour, then 10 min, then hourly;
// others' topics with people in them 5 min / 30 min for a day; bot-only topics only while active (within the hour).
function threadInterval(th: any, age: number, tight: boolean) {
 if (th.ours) return age < H ? 0 : age < 24 * H ? 10 * M : 60 * M;
 if (tight) return Infinity;
 if (th.human) return age < H ? 5 * M : age < 24 * H ? 30 * M : Infinity;
 return age < H ? 10 * M : Infinity;
}

export async function pollChats(onMessage: OnPolled) {
 if (!pollEnabled()) return;
 if (polling) return;
 polling = true;
 try {
  for (const row of db.prepare("SELECT space_id,kind FROM credentials WHERE kind='feishu'").all() as any[]) {
   const space = row.space_id;
   const c = credential(space, 'feishu');
   if (!c?.enabled || !credential(space, 'feishu_cli')) continue;
   const meta = botMeta.get(c.appId);
   if (!meta?.openId) continue;
   await appScopes(space);
   const pushed = eventsOnly(space);
   if (feedMode.get(space) !== pushed) {
    feedMode.set(space, pushed);
    event('connection', pushed ? tr('Feishu pushes all group messages, including messages from bots. Polling is off.','群消息全部由飞书推送接收（应用有接收机器人消息的权限），不主动读取') : tr('This app cannot receive bot messages in groups. Polling groups and threads uses API quota.','飞书应用缺少「接收群内机器人消息」权限：定时读取群和话题（占 API 额度）'), space);
   }
   // The chat list: membership events keep it current when pushed; a slow re-list catches anything missed.
   if (!meta.listed || Date.now() - meta.listed > relistAfter(pushed)) {
    meta.listed = Date.now();
    const r = await runLark(space, ['im', '+chat-list', '--as', 'bot', '--page-all', '--page-limit', '5']).catch(() => null);
    if (r?.ok) {
     const chats = r.data?.chats || r.chats || [];
     db.prepare('UPDATE chats SET member=0 WHERE app_id=?').run(c.appId);
     for (const ch of chats) registerChat(c.appId, space, ch.chat_id, {name: ch.name || '', kind: 'group', member: 1});
    }
   }
   const targets = db.prepare("SELECT * FROM chats WHERE app_id=? AND kind!='p2p' AND (member=1 OR chat_id IN (SELECT value FROM json_each(?)))")
    .all(c.appId, JSON.stringify(c.listenChats || [])) as any[];
   for (const ch of targets) {
    if (pushed) {
     if (caughtUp.has(ch.chat_id)) continue;
     caughtUp.add(ch.chat_id);
    }
    else if (chatResting(ch)) continue;
    // A chat that could not be read is not followed into its topics this pass.
    if (!await readChat(space, c, meta, ch, onMessage)) continue;
    // The chat listing shows only a topic's first message, and Feishu pushes no event for a reply that doesn't @ the bot,
    // so replies inside topics are read topic by topic. Every topic active in the last 3 days is followed so Herald knows
    // what was said there; topics Herald took part in and ones active within the hour are read every pass, others less often.
    if (pushed) continue;
    await readThreads(space, c, meta, ch, onMessage);
   }
  }
 } finally { polling = false; }
}

/** Reads a chat's messages since its cursor and moves the cursor; false when the read failed. */
async function readChat(space: string, c: any, meta: any, ch: any, onMessage: OnPolled) {
 pollSpend(space);
 const start = ch.cursor ? new Date(new Date(ch.cursor).getTime() - CURSOR_OVERLAP_MS) : new Date(Date.now() - FIRST_READ_BACK_MS);
 const args = ['im', '+chat-messages-list', '--chat-id', ch.chat_id, '--start', localIso(start), '--order', 'asc', '--page-size', '50', '--page-all', '--page-limit', '4', '--no-reactions', '--as', 'user'];
 const r = await runLark(space, args).catch((e: any) => ({ok: false, diagnostic: e.message}));
 if (!r?.ok) {
  registerChat(c.appId, space, ch.chat_id, {polled: now(), poll_error: String(r?.error?.message || r?.diagnostic || tr('Read failed','读取失败')).slice(0, 300)});
  return false;
 }
 let cursor = ch.cursor;
 for (const x of (r.data?.messages || r.messages || [])) {
  if (x.deleted || !x.message_id) continue;
  const created = parseFeishuTime(x.create_time);
  const backfill = !ch.cursor && Date.now() - new Date(created).getTime() > CHAT_BACKFILL_MS;
  await onMessage(space, c, polledMessage(x, ch.chat_id, created, x.thread_id || null, backfill), meta);
  if (!cursor || created > cursor) cursor = created;
 }
 registerChat(c.appId, space, ch.chat_id, {cursor: cursor || now(), polled: now(), poll_error: ''});
 return true;
}

/** Reads the replies in a chat's topics that are due (see threadInterval), within the hourly budget. */
async function readThreads(space: string, c: any, meta: any, ch: any, onMessage: OnPolled) {
 const t0 = Date.now();
 const tight = overBudget(space);
 const warnKey = space + new Date().getHours();
 if (tight && budgetWarned !== warnKey) {
  budgetWarned = warnKey;
  event('connection', tr('Feishu reached {limit} reads per hour. For now, only group messages and new threads involving {agent} will be read.','飞书读取已达每小时 {limit} 次上限，本小时只读群消息和 {agent} 参与的新话题',{limit:POLL_BUDGET,agent:AGENT}), space);
 }
 const rows = db.prepare("SELECT thread_id,max(sender_id=?) ours,max(sender_type!='app') human,max(created) last FROM chat_messages WHERE app_id=? AND chat_id=? AND thread_id IS NOT NULL AND created>? GROUP BY thread_id")
  .all(meta.openId, c.appId, ch.chat_id, new Date(t0 - THREAD_DAYS * DAY).toISOString()) as any[];
 const threads = rows
  .map(th => {
   const age = t0 - new Date(th.last).getTime();
   return {...th, overdue: t0 - (threadRead.get(th.thread_id) || 0) - threadInterval(th, age, tight)};
  })
  .filter(th => th.overdue >= 0 && (!tight || th.ours && t0 - new Date(th.last).getTime() < H))
  .sort((a, b) => b.ours - a.ours || b.overdue - a.overdue)
  .slice(0, THREADS_PER_PASS);
 for (const th of threads) {
  markThreadRead(th.thread_id, t0);
  pollSpend(space);
  const args = ['im', '+threads-messages-list', '--thread', th.thread_id, '--order', 'desc', '--page-size', '50', '--no-reactions', '--as', 'user'];
  const t = await runLark(space, args).catch((e: any) => ({ok: false, diagnostic: e.message}));
  if (!t?.ok) {
   registerChat(c.appId, space, ch.chat_id, {poll_error: (tr('Unable to read thread','话题读取失败 ') + th.thread_id + '：' + String(t?.error?.message || t?.diagnostic || '?')).slice(0, 300)});
   continue;
  }
  for (const x of [...(t.data?.messages || t.messages || [])].reverse()) {
   if (x.deleted || !x.message_id) continue;
   const created = parseFeishuTime(x.create_time);
   const backfill = Date.now() - new Date(created).getTime() > THREAD_BACKFILL_MS;
   await onMessage(space, c, polledMessage(x, ch.chat_id, created, x.thread_id || th.thread_id, backfill), meta);
  }
 }
}

/** Feishu times: epoch seconds or milliseconds, or "YYYY-MM-DD HH:MM[:SS]" in the configured time zone; as a UTC ISO string. */
const parseFeishuTime = (s: string) => {
 if (!s) return now();
 if (/^\d{10,13}$/.test(s)) return new Date(Number(s) * (s.length === 10 ? 1000 : 1)).toISOString();
 const u = new Date(s.replace(' ', 'T') + (s.length <= 16 ? ':00' : '') + 'Z'), d = new Date(u.getTime() - tzOffset(u) * 60e3);
 return Number.isFinite(d.getTime()) ? d.toISOString() : now();
};
export const botMeta = new Map<string, {openId: string, name: string, listed?: number}>();

/** The config view's extra: how this app receives group messages and which scopes it still lacks (with apply links). */
export async function feishuReceive(space: string, appId: string, refresh: boolean) {
 const s = await appScopes(space, refresh).catch(() => null);
 if (!s?.granted) return {checked: false, error: s?.error || tr('Read failed','读取失败')};
 const missing = missingScopes(s.granted).map(({scope, why}) => ({scope, why}));
 const userElsewhere = userScopesElsewhere(space), notInLogin = s.user?.notInLogin || [];
 const authUrl = (scopes: string[], tokenType: string) =>
  `https://open.feishu.cn/app/${encodeURIComponent(appId)}/auth?q=${scopes.join(',')}&op_from=openapi&token_type=${tokenType}`;
 return {
  checked: true, eventsOnly: eventsOnly(space), missing, userElsewhere, notInLogin,
  userApplyUrl: userElsewhere.length ? authUrl(userElsewhere, 'user') : null,
  applyUrl: missing.length ? authUrl(missing.map(x => x.scope), 'tenant') : null,
 };
}
