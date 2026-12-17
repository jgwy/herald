// Herald's memory of its own work. Every finished task becomes one episode: where and from whom the request came,
// what was asked, what Herald answered or did, and the traces it left (extensions' records such as jobs, links, tools used). Episodes are
// built from the task records (no model call), indexed for full-text search (trigram, so Chinese works), and used two
// ways: the most relevant ones are attached to every new message (only those fit for the current audience), and the
// recall tool searches and reads them on demand.
// Who remembers what follows the knowledge library: the global scene (the main company and the owner's own chats) recalls
// nearly everything (the owner's private chats only in his own private conversations), each other company only its
// own work, each friend only their own requests. Reading another scope through recall taints the task like any other
// cross-company read, so it cannot be posted where that audience may not see it.
// Entry points: recordEpisode (a task finished) and backfillEpisodes; memoryFor (the block attached to a new message);
// recall (the recall tool); episodeScope / recallScopes / keywords for other modules.
import {db, now, root, hash} from '../store.ts';
import {join} from 'node:path';
import {existsSync, mkdirSync, readFileSync, chownSync, cpSync, rmSync, readdirSync, statSync} from 'node:fs';
import {channelOf} from '../channel.ts';
import {kbSearch} from './kb.ts';
import {AGENT, OWNER, TZ_LABEL, localTime, profile, tzOffset} from '../profile.mjs';
import {extensionTraces} from '../extensions.ts';
import {fromHook} from '../access/who.ts';

db.exec(`CREATE TABLE IF NOT EXISTS episodes(task_id TEXT PRIMARY KEY,scope TEXT NOT NULL,chat_id TEXT,place TEXT,asker TEXT,asker_id TEXT,
 cli_user TEXT,mode TEXT,status TEXT,title TEXT,request TEXT,outcome TEXT,traces TEXT,created TEXT,updated TEXT);
CREATE INDEX IF NOT EXISTS episodes_scope ON episodes(scope,created);
CREATE INDEX IF NOT EXISTS episodes_chat ON episodes(chat_id,created);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(task_id UNINDEXED,title,request,outcome,traces,people,tokenize='trigram');`);

const origin = (t: any) => {
 try {
  return JSON.parse(t.origin || '{}');
 } catch {
  return {};
 }
};
const clip = (s: any, n: number) => {
 const x = String(s ?? '').replace(/\s+/g, ' ').trim();
 return x.length > n ? x.slice(0, n) + '…' : x;
};
const sg = (iso: string) => localTime(iso);

/** The scope an episode belongs to: a company, 'private' (the owner's own chats, dashboard, CLI) or 'guest'. */
export function episodeScope(t: any) {
 const o = origin(t);
 if (t.space_id !== 'private') return t.space_id;
 return o.chatId && !o.isPrivate ? (o.configSpace || 'private') : 'private';
}
/** Scopes a task may recall from (search and read). */
export function recallScopes(t: any): string[] {
 const o = origin(t);
 // A webhook's task (access/hook.ts): an outside agent reads whatever it gets, so only shared memories.
 if (fromHook(o)) return ['shared'];
 if (t.space_id === 'guest') return ['guest'];
 if (t.space_id !== 'private') return [t.space_id];
 const all = (db.prepare('SELECT DISTINCT scope FROM episodes').all() as any[]).map(r => r.scope);
 return o.isPrivate || !o.chatId ? all : all.filter(s => s !== 'private');
}
/** Scopes whose memories may be attached to this message unasked: only what its audience may see. */
function attachScopes(t: any): string[] {
 const o = origin(t);
 if (t.space_id === 'guest') return ['guest'];
 if (t.space_id !== 'private') return [t.space_id];
 return o.isPrivate || !o.chatId ? recallScopes(t) : [o.configSpace || 'private'];
}

const SILENT = /^\s*(\[静默\]|静默|NO_REPLY)\s*$/;
const SENT_MESSAGES_SQL = "SELECT body FROM outbox WHERE task_id=? AND kind='message' AND status='sent' ORDER BY created";
/** What a task actually told people: its result, or, when it answered with send_message and ended "[静默]", the messages
 *  it sent. Such answers used to vanish from episodes, hand-overs and distillation (12-07 week: 67 of 68 lost). */
export function spokenResult(t: any): string {
 const result = String(t?.result || '').trim();
 if (result && !SILENT.test(result)) return result;
 const sent = (db.prepare(SENT_MESSAGES_SQL).all(t.id) as any[]).map(r => String(r.body)).join('\n\n').trim();
 return sent || result;
}
/** The person's request without the system's framing paragraphs (【…】 blocks added for the CLI and wakes). */
function requestText(t: any) {
 const parts = String(t.prompt || '').split(/\n\n+/)
  .filter(p => !/^\s*【/.test(p) && !/^\s*对方(的任务说明|上传的文件)/.test(p));
 return clip(parts.join('\n') || t.prompt, 1500);
}

const MAX_TOOLS_LISTED = 8;
const MAX_LINKS = 6;
function traces(t: any) {
 const out: string[] = [];
 // Extensions' traces first (e.g. "作业 <id> <name>（<status>）" per cloud job).
 for (const x of extensionTraces(t)) {
  if (!out.includes(x)) out.push(x);
 }
 const tools = new Map<string, number>();
 const toolRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind IN ('tool/call','assistant') ORDER BY id LIMIT 400")
  .all(t.id) as any[];
 for (const c of toolRows) {
  for (const m of String(c.text).matchAll(/"name":"(?:mcp__herald__)?([\w-]+)"/g)) {
   tools.set(m[1], (tools.get(m[1]) || 0) + 1);
  }
 }
 if (tools.size) {
  const used = [...tools].sort((a, b) => b[1] - a[1]).slice(0, MAX_TOOLS_LISTED).map(([k, n]) => n > 1 ? `${k}×${n}` : k);
  out.push('用到：' + used.join('、'));
 }
 const links = [...new Set(String(t.result || '').match(/https?:\/\/[^\s<>"'）)】，。；]+/g) || [])].slice(0, MAX_LINKS);
 if (links.length) out.push('链接：' + links.join(' '));
 return out.join('；');
}

/** Where the request came from, as the episode shows it (CLI, dashboard, a private chat or a named group). */
function placeOf(t: any, o: any, app: string, chatName: string) {
 if (o.cli) return t.space_id === 'guest' ? `命令行（朋友 ${o.cliName || ''}）` : '命令行';
 if (!o.chatId) return '看板';
 if (o.isPrivate) return `${app}私聊`;
 return `${app}群「${chatName || o.chatId}」`;
}
/** Who asked: the owner (his chats, his own CLI, the dashboard), else the friend or the sender. */
function askerOf(t: any, o: any) {
 const byOwner = o.isOwner || (o.cli && t.space_id !== 'guest') || o.platform === 'dashboard';
 return byOwner ? OWNER : o.cliName || o.senderName || o.senderId || '';
}
/** What came of the request: the answer, or why it was not finished / was cancelled. */
function outcomeOf(t: any, result: string) {
 if (t.status === 'blocked') return `没完成：${clip(t.error, 400)}${result ? `；已答复：${clip(result, 500)}` : ''}`;
 if (t.status === 'cancelled') return `已取消${result ? `；${clip(result, 600)}` : ''}`;
 return clip(result.replace(/^\s*(\[群内\]|【群内】)\s*/, ''), 1200);
}
function dropEpisode(taskId: string) {
 db.prepare('DELETE FROM episodes WHERE task_id=?').run(taskId);
 db.prepare('DELETE FROM episodes_fts WHERE task_id=?').run(taskId);
}
// A task that left an extension trace (e.g. started a cloud job) is remembered even without a written answer.
const leftTraces = (t: any) => extensionTraces(t).length > 0;

const UPSERT_EPISODE = `INSERT INTO episodes(task_id,scope,chat_id,place,asker,asker_id,cli_user,mode,status,title,request,outcome,traces,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(task_id) DO UPDATE SET scope=excluded.scope,place=excluded.place,status=excluded.status,title=excluded.title,request=excluded.request,outcome=excluded.outcome,traces=excluded.traces,updated=excluded.updated`;

/** Builds (or refreshes) the episode for one task. Tests, knowledge passes and silent rounds leave none. */
export function recordEpisode(taskId: string) {
 const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
 if (!t) return;
 const o = origin(t), result = spokenResult(t);
 const drop = () => dropEpisode(t.id);
 const kept = () => leftTraces(t);
 if (t.mode === 'distill' || o.test || (t.executor === 'direct' && !kept())) return drop();
 if (!['complete', 'scheduled', 'blocked', 'cancelled'].includes(t.status)) return;
 if (t.status !== 'blocked' && (!result || SILENT.test(result)) && !kept()) return drop();
 const scope = episodeScope(t);
 const app = channelOf(o.platform)?.appName || String(o.platform || '');
 const chatName = o.chatId ? ((db.prepare('SELECT name FROM chats WHERE chat_id=?').get(o.chatId) as any)?.name || '') : '';
 const place = placeOf(t, o, app, chatName);
 const asker = askerOf(t, o);
 const outcome = outcomeOf(t, result);
 const title = clip(String(t.title || '').replace(/^(命令行：|旁听：|接续：)+/, ''), 120);
 const request = requestText(t);
 const tr = traces(t);
 db.prepare(UPSERT_EPISODE).run(
  t.id, scope, o.chatId || null, place, asker, o.senderId || o.cliUser || null, o.cliUser || null,
  t.mode, t.status, title, request, outcome, tr, t.created, t.updated || now());
 db.prepare('DELETE FROM episodes_fts WHERE task_id=?').run(t.id);
 db.prepare('INSERT INTO episodes_fts(task_id,title,request,outcome,traces,people) VALUES(?,?,?,?,?,?)')
  .run(t.id, title, request, outcome, tr, `${asker} ${place}`);
}

/** One-time: episodes for every task that finished before memory existed. */
export function backfillEpisodes() {
 let n = 0;
 const finished = db.prepare("SELECT id FROM tasks WHERE status IN ('complete','scheduled','blocked','cancelled') AND mode!='distill' ORDER BY created")
  .all() as any[];
 for (const r of finished) {
  try {
   recordEpisode(r.id);
   n++;
  } catch {}
 }
 return n;
}

// ---------- finding the right memories ----------
const STOP_WORDS = '说的 似乎 无法 完了 上次 一下 一个 这个 那个 什么 怎么 怎样 为什么 为啥 现在 还是 可以 是否 我们 你们 他们 自己 没有 不是 就是 然后 但是 因为 所以 如果 已经 知道 看看 帮我 一起 这些 那些 之前 刚才 还有 时候 东西 问题 情况 这样 那样 需要 应该 能不能 有没有 好的 谢谢 收到 同学 后来 怎么样 能用 解决 处理 结果 进展 大家 老师 请问 麻烦';
const STOP = new Set([
 ...STOP_WORDS.split(' '),
 ...[AGENT, AGENT.toLowerCase(), OWNER, profile.owner.nickname].filter(Boolean),
]);
const seg = new Intl.Segmenter('zh', {granularity: 'word'});
/** Single characters that end a joined run (grammar words, pronouns). */
const PARTICLES = '的了是在和与及说问也都就又要把被让给对向从到我你他她它这那吗呢吧啊么个呀哦嗯';
/** Distinct keywords of a message: Chinese words of 2+ characters, and ids/names of 3+ letters or digits. */
export function keywords(text: string, max = 14) {
 const s = String(text || '').replace(/<at[^>]*>[^<]*<\/at>/g, ' ').replace(/https?:\/\/\S+/g, ' ').slice(0, 4000);
 const words = new Set<string>();
 for (const m of s.match(/[A-Za-z0-9][\w.-]{2,}/g) || []) {
  if (!STOP.has(m)) words.add(m.toLowerCase());
 }
 // Names the segmenter does not know come out as single characters (a two-character name → two pieces): consecutive single
 // Chinese characters are joined back, broken at particles, so project and people names still count.
 let run = '';
 const flush = () => { if (run.length >= 2 && run.length <= 6 && !STOP.has(run)) words.add(run); run = ''; };
 for (const w of seg.segment(s)) {
  const x = w.segment.trim();
  if (w.isWordLike && /^[一-鿿]$/.test(x) && !PARTICLES.includes(x)) { run += x; continue; }
  flush();
  if (w.isWordLike && /[一-鿿]/.test(x) && x.length >= 2 && !STOP.has(x)) words.add(x);
 }
 flush();
 return [...words].sort((a, b) => b.length - a.length).slice(0, max);
}
/** Same-chat episodes count this much more. */
const SAME_CHAT_BOOST = 1.5;
/** A score halves after this many days. */
const RECENCY_DAYS = 21;
/** How well an episode matches the keywords: weighted field hits, longer keywords count more, newer and same-chat higher. */
function score(e: any, kws: string[], chatId: string | null) {
 let s = 0;
 const lc = (x: any) => String(x || '').toLowerCase();
 const fields: [string, number][] = [
  [lc(e.title), 3], [lc(e.request), 2], [lc(e.outcome), 1], [lc(e.traces), 2], [lc(e.asker) + ' ' + lc(e.place), 1.5],
 ];
 for (const k of kws) {
  let hit = 0;
  for (const [f, w] of fields) {
   if (f.includes(k)) hit += w;
  }
  s += hit * Math.min(4, k.length) / 2;
 }
 if (!s) return 0;
 if (chatId && e.chat_id === chatId) s *= SAME_CHAT_BOOST;
 const days = (Date.now() - Date.parse(e.created)) / 86400e3;
 return s / (1 + days / RECENCY_DAYS);
}
/** The newest episodes of these scopes (a friend: only their own), excluding the task itself. */
function candidates(scopes: string[], t: any, limit = 3000) {
 if (!scopes.length) return [];
 const user = t.space_id === 'guest' ? origin(t).cliUser : null;
 const sql = `SELECT * FROM episodes WHERE scope IN (${scopes.map(() => '?').join(',')}) AND task_id!=? ${user ? 'AND cli_user=?' : ''} ORDER BY created DESC LIMIT ?`;
 return db.prepare(sql).all(...scopes, t.id, ...(user ? [user] : []), limit) as any[];
}
/** One episode as a line of the memory block. */
const line = (e: any) => {
 const who = e.asker ? ' · ' + e.asker : '';
 const job = e.traces && /作业/.test(e.traces) ? `（${clip(e.traces.split('；')[0], 60)}）` : '';
 return `- [${sg(e.created)} · ${e.place}${who}] ${clip(e.title, 50)} → ${clip(e.outcome, 110)}${job}（#${e.task_id.slice(0, 8)}）`;
};

const RELEVANT_MIN_SCORE = 1.5;
const MAX_RELEVANT = 5;
const MAX_RECENT = 4;
/** Elsewhere, an episode counts as possibly relevant from this score. */
const WIDER_MIN_SCORE = 3;
/** Tag that marks a chat's profile page (knowledge library, maintained by distill passes and corrections). */
export const chatTag = (chatId: string) => 'chat:' + chatId;
const PROFILE_CHARS = 700;
/** The chat's standing context: which project, repositories, people and settled decisions it is about. Without it a
 *  group's questions can be answered from the wrong repository. */
function chatProfile(chatId: string | null | undefined, scopes: string[]) {
 if (!chatId || !scopes.length) return '';
 const page: any = db.prepare(`SELECT path,title,summary,body FROM documents WHERE path IS NOT NULL AND tags LIKE ? AND space_id IN (${scopes.map(() => '?').join(',')}) ORDER BY updated DESC LIMIT 1`)
  .get('%' + chatTag(chatId) + '%', ...scopes);
 if (!page) return '';
 return `【本群档案】/library/${page.path}（${clip(page.title, 40)}）：\n${clip(String(page.body || page.summary).trim(), PROFILE_CHARS)}`;
}
/** The memory block attached to a message: what Herald did before that bears on it, and in a new session what it
 *  recently did in this conversation; plus knowledge pages that match. Empty when nothing is relevant. */
export function memoryFor(t: any, freshSession: boolean) {
 if (t.mode === 'distill' || origin(t).test) return '';
 const o = origin(t), scopes = attachScopes(t), kws = keywords(`${t.title || ''}\n${t.prompt || ''}`);
 const pool = candidates(scopes, t);
 const relevant = kws.length
  ? pool.map(e => ({e, s: score(e, kws, o.chatId || null)}))
   .filter(x => x.s >= RELEVANT_MIN_SCORE)
   .sort((a, b) => b.s - a.s)
   .slice(0, MAX_RELEVANT)
   .map(x => x.e)
  : [];
 const recent = freshSession && o.chatId
  ? pool.filter(e => e.chat_id === o.chatId && !relevant.includes(e)).slice(0, MAX_RECENT)
  : [];
 const parts: string[] = [];
 const profile = chatProfile(o.chatId, scopes);
 if (profile) parts.push(profile);
 if (relevant.length) parts.push(`【相关记忆】你以前做过的、和这条有关的事（是你当时的答复，可能已被纠正；细节用 recall id=<#编号> 读全文）：\n${relevant.map(line).join('\n')}`);
 if (recent.length) parts.push(`【本聊天最近做过的事】\n${recent.map(line).join('\n')}`);
 // Elsewhere (other companies' work, readable only through recall): say that it exists, never what it says.
 const wider = recallScopes(t).filter(s => !scopes.includes(s));
 if (kws.length && wider.length) {
  const n = candidates(wider, t, 2000).filter(e => score(e, kws, null) >= WIDER_MIN_SCORE).length;
  if (n) parts.push(`（其他范围还有 ${n} 条可能相关的记忆，需要时用 recall 查；那些内容不能直接发到本聊天。）`);
 }
 if (kws.length) {
  try {
   const pages = (kbSearch(t.space_id, kws.slice(0, 6).join(' '), 6) as any[])
    .filter((p: any) => scopes.includes(p.scope) || p.scope === 'shared')
    .slice(0, 3);
   if (pages.length) parts.push(`【相关知识页】先读再答，别凭印象说不知道：\n${pages.map(p => `- ${p.path || p.id}：${clip(p.title, 60)}${p.summary ? `——${clip(p.summary, 120)}` : ''}`).join('\n')}`);
  } catch {}
 }
 return parts.join('\n');
}

// ---------- the recall tool ----------
const MIN_ID_CHARS = 4;
/**
 * A task with no episode yet (still under way): its live status, request and latest calls, when the asker may see it.
 * Without it, recall about one's own sibling request that is still running finds nothing.
 */
function openTask(prefix: string, scopes: string[], user: any) {
 const t: any = db.prepare('SELECT * FROM tasks WHERE id LIKE ?').get(prefix + '%');
 if (!t || t.mode === 'distill' || ['complete', 'cancelled'].includes(t.status)) return null;
 if (!scopes.includes(episodeScope(t))) return null;
 if (user && origin(t).cliUser !== user) return null;
 const callRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind='tool/call' ORDER BY id DESC LIMIT 5").all(t.id) as any[];
 const latestCalls = callRows.reverse().map(c => clip(c.text, 240));
 return {
  space_id: episodeScope(t), id: t.id.slice(0, 8), when: `${sg(t.created)} ${TZ_LABEL}`, status: t.status, executor: t.executor,
  title: clip(t.title, 120), request: requestText(t), traces: traces(t), latestCalls,
  note: '这项还没结束，所以还没有记忆：上面是它现在的状态、请求和最近的工具调用；要等它的结果，用 schedule_wake 过一会儿再查',
 };
}
/** One episode in full: the original request, the whole answer and the tool calls. */
function recallOne(b: any, scopes: string[], user: any) {
 const prefix = String(b.id).trim().replace(/^#/, '').slice(0, 36);
 const notFound = () => Object.assign(new Error('没有这条记忆，或当前场景不能读'), {statusCode: 404});
 if (prefix.length < MIN_ID_CHARS) throw notFound();
 const e: any = db.prepare('SELECT * FROM episodes WHERE task_id LIKE ?').get(prefix + '%');
 if (!e) {
  const open = openTask(prefix, scopes, user);
  if (open) return open;
 }
 if (!e || !scopes.includes(e.scope) || (user && e.cli_user !== user)) throw notFound();
 const full: any = db.prepare('SELECT prompt,result,error FROM tasks WHERE id=?').get(e.task_id) || {};
 const callRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind='tool/call' ORDER BY id LIMIT 40").all(e.task_id) as any[];
 const calls = callRows.map(c => clip(c.text, 240));
 return {
  space_id: e.scope, id: e.task_id.slice(0, 8), when: `${sg(e.created)} ${TZ_LABEL}`, place: e.place, asker: e.asker, status: e.status,
  request: clip(full.prompt, 4000), answer: clip(full.result, 6000), error: full.error ? clip(full.error, 1000) : undefined,
  traces: e.traces, toolCalls: calls,
 };
}
/** Midnight of a YYYY-MM-DD day in the owner's time zone (an invalid date stays invalid and throws on toISOString). */
function localMidnight(day: any) {
 const utc = Date.parse(String(day) + 'T00:00:00Z');
 return new Date(utc - tzOffset(new Date(utc)) * 60e3);
}
export function recall(w: any, b: any) {
 const t = w.task, scopes = recallScopes(t), user = t.space_id === 'guest' ? origin(t).cliUser : null;
 if (b?.id) return recallOne(b, scopes, user);
 const limit = Math.min(30, Math.max(1, Number(b?.limit) || 10));
 let pool: any[];
 const only = b?.scope ? [String(b.scope)].filter(s => scopes.includes(s)) : scopes;
 if (b?.scope && !only.length) throw Object.assign(new Error(`当前场景不能回忆 ${b.scope} 的事`), {statusCode: 403});
 pool = candidates(only, t, 5000);
 if (b?.chat && origin(t).chatId) pool = pool.filter(e => e.chat_id === origin(t).chatId);
 // The dates are converted per episode, as before: a bad date only throws when there is an episode to compare.
 const dayStart = (d: any) => localMidnight(d).toISOString();
 const dayEnd = (d: any) => new Date(localMidnight(d).getTime() + 86400e3).toISOString();
 if (b?.since) pool = pool.filter(e => e.created >= dayStart(b.since));
 if (b?.until) pool = pool.filter(e => e.created < dayEnd(b.until));
 if (b?.who) pool = pool.filter(e => String(e.asker || '').includes(String(b.who)));
 const kws = keywords(String(b?.query || ''));
 const ranked = kws.length
  ? pool.map(e => ({e, s: score(e, kws, origin(t).chatId || null)})).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.e)
  : pool;
 const items = ranked.slice(0, limit).map(e => ({
  space_id: e.scope, id: e.task_id.slice(0, 8), when: sg(e.created), place: e.place, asker: e.asker, status: e.status,
  title: e.title, outcome: clip(e.outcome, 300), traces: clip(e.traces, 200),
 }));
 return {count: ranked.length, items,
  hint: ranked.length ? '用 id 读一条的全文（原始请求、完整答复、工具调用）' : '没找到：换个关键词（人名、项目名、作业号），或去掉日期/范围条件'};
}


// ---- The agent's own long-term memory (owner 12-17: "不如 claude 自己的 memory 整理") ----
// A folder of notes the agent keeps itself (MEMORY.md index + one file per matter), shared by every conversation of the
// same audience so a new session starts knowing what earlier ones learned: the owner's own conversations share one;
// each group chat, each other person's private chat and each CLI user has their own, so nothing crosses audiences.
// Harnesses with native memory (Claude Code autoMemoryDirectory) write it themselves; others get MEMORY.md as a note.
const MEMORY_UID = 10001;
const MEMORY_INDEX_MAX = 25000;
export function memoryDirFor(t: any): string | null {
 const o = origin(t);
 if (o.test || t.mode === 'distill' || fromHook(o)) return null;
 // Overheard rounds don't write lasting things (as for the library, policy.ts knowledge.write), and a task that already
 // read what its audience may not see writes nothing they would read later (code audit 12-17).
 if (o.implicit || !['', '[]'].includes(String(t.taint ?? ''))) return null;
 // The owner's own memory only where only he reads (his private chats, dashboard, CLI), one per scene. In a
 // company's group or chat, memory follows the audience like everyone else's, so nothing of his private matters or
 // another company's reaches a group (code audit 12-17).
 const owner = (!!o.isOwner || o.platform === 'dashboard' || o.cliUser === 'owner') && (!o.chatId || !!o.isPrivate);
 const scope = owner ? 'owner'
  : o.cliUser ? 'cli-' + hash(String(o.cliUser)).slice(0, 12)
  : o.chatId && !o.isPrivate ? 'chat-' + hash(String(o.chatId)).slice(0, 12)
  : o.senderId ? 'person-' + hash(String(o.senderId)).slice(0, 12) : null;
 if (!scope) return null;
 const dir = join(root, 'spaces', t.space_id, 'agent-memory', scope);
 if (!existsSync(dir)) {
  mkdirSync(dir, {recursive: true, mode: 0o770});
  try { chownSync(dir, MEMORY_UID, MEMORY_UID); } catch {}
 }
 return dir;
}
/** MEMORY.md for harnesses that don't load it themselves. */
export function memoryIndex(dir: string | null): string {
 if (!dir) return '';
 const f = join(dir, 'MEMORY.md');
 return existsSync(f) ? readFileSync(f, 'utf8').slice(0, MEMORY_INDEX_MAX) : '';
}

// A turn that ends tainted (it read what this audience may not see: lifecycle.ts) must not leave it in the audience's
// notes: the folder is copied when the turn starts and put back if it ends so. The owner's own folder needs none.
const SNAP_DAY_MS = 24 * 3600e3;
const snapOf = (dir: string, taskId: string) => join(dir, '..', `.snap-${taskId}`);
export function snapshotMemory(dir: string | null, taskId: string) {
 if (!dir || dir.endsWith('/owner')) return;
 const parent = join(dir, '..');
 for (const f of readdirSync(parent)) {
  if (!f.startsWith('.snap-')) continue;
  try { if (Date.now() - statSync(join(parent, f)).mtimeMs > SNAP_DAY_MS) rmSync(join(parent, f), {recursive: true, force: true}); } catch {}
 }
 const snap = snapOf(dir, taskId);
 rmSync(snap, {recursive: true, force: true});
 cpSync(dir, snap, {recursive: true, preserveTimestamps: true});
}
// The copy is made by the service: hand the folder back to the harness's user.
function giveToHarness(dir: string) {
 try { chownSync(dir, MEMORY_UID, MEMORY_UID); } catch { return; }
 for (const f of readdirSync(dir, {withFileTypes: true})) {
  const p = join(dir, f.name);
  if (f.isDirectory()) giveToHarness(p);
  else try { chownSync(p, MEMORY_UID, MEMORY_UID); } catch {}
 }
}
/** At the end of the turn: back to the copy when the turn ended tainted, else drop the copy. */
export function settleMemory(dir: string | null, taskId: string, tainted: boolean) {
 if (!dir) return;
 const snap = snapOf(dir, taskId);
 if (!existsSync(snap)) return;
 if (tainted) {
  rmSync(dir, {recursive: true, force: true});
  cpSync(snap, dir, {recursive: true, preserveTimestamps: true});
  giveToHarness(dir);
 }
 rmSync(snap, {recursive: true, force: true});
}
