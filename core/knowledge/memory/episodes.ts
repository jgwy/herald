// Episode schema, scoping, recording, and backfill from finished tasks.
import {db, now} from '../../store.ts';
import {channelOf} from '../../channel.ts';
import {OWNER, localTime} from '../../profile.mjs';
import {extensionTraces} from '../../extensions.ts';
import {fromHook, isDashboardOwner} from '../../access/who.ts';
import {peerSpaces} from '../../access/disclosure.ts';

db.exec(`CREATE TABLE IF NOT EXISTS episodes(task_id TEXT PRIMARY KEY,scope TEXT NOT NULL,chat_id TEXT,place TEXT,asker TEXT,asker_id TEXT,
 cli_user TEXT,mode TEXT,status TEXT,title TEXT,request TEXT,outcome TEXT,traces TEXT,created TEXT,updated TEXT);
CREATE INDEX IF NOT EXISTS episodes_scope ON episodes(scope,created);
CREATE INDEX IF NOT EXISTS episodes_chat ON episodes(chat_id,created);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(task_id UNINDEXED,title,request,outcome,traces,people,tokenize='trigram');`);

// Keep episodes_fts populated if an existing database has episodes without FTS rows.
const episodeCount = Number((db.prepare('SELECT COUNT(*) n FROM episodes').get() as any)?.n || 0);
const ftsCount = episodeCount ? Number((db.prepare('SELECT COUNT(*) n FROM episodes_fts').get() as any)?.n || 0) : 0;
if (episodeCount > 0 && ftsCount === 0) {
 db.prepare(`INSERT INTO episodes_fts(task_id,title,request,outcome,traces,people)
  SELECT task_id,title,request,outcome,traces,coalesce(asker,'')||' '||coalesce(place,'') FROM episodes`).run();
}

export const origin = (t: any) => {
 try { return JSON.parse(t.origin || '{}'); } catch { return {}; }
};

export const clip = (s: any, n: number) => {
 const x = String(s ?? '').replace(/\s+/g, ' ').trim();
 return x.length > n ? x.slice(0, n) + '…' : x;
};

export const sg = (iso: string) => localTime(iso);

/** The scope an episode belongs to: a company, 'private' or 'guest'. */
export function episodeScope(t: any) {
 const o = origin(t);
 if (t.space_id !== 'private') return t.space_id;
 return o.chatId && !o.isPrivate ? (o.configSpace || 'private') : 'private';
}

/** Scopes a task may recall from (search and read). */
export function recallScopes(t: any): string[] {
 const o = origin(t);
 if (o.connectionGrantId) return [];
 if (fromHook(o)) return ['shared'];
 if (o.platform === 'web') return [t.space_id];
 if (t.space_id === 'guest') return o.cliUser ? ['guest'] : [];
 if (t.space_id !== 'private') return peerSpaces(t.space_id);
 const all = (db.prepare('SELECT DISTINCT scope FROM episodes').all() as any[]).map(r => r.scope);
 return o.isPrivate || !o.chatId ? all : all.filter(s => s !== 'private');
}

/** Scopes whose memories may be attached to this message unasked: only what its audience may see. */
export function attachScopes(t: any): string[] {
 const o = origin(t);
 if (o.connectionGrantId || o.sharedThread || o.test || o.ownerAnswerId || o.answeredByOwner || t.mode === 'distill' || fromHook(o)) return [];
 if ((o.globalGroup || t.space_id === 'private' && o.chatId) && !o.isPrivate && (!o.configSpace || o.configSpace === 'private')) return [];
 if (t.space_id === 'guest') return o.cliUser ? ['guest'] : [];
 if (t.space_id !== 'private') return [t.space_id];
 return o.isPrivate || !o.chatId ? recallScopes(t) : [o.configSpace];
}

const SILENT = /^\s*(\[静默\]|静默|NO_REPLY)\s*$/;
// A turn may also have notified the owner privately or posted to another
// conversation. Only the answer delivered to the original audience belongs here.
const SENT_MESSAGES_SQL = `SELECT o.body FROM outbox o JOIN tasks t ON t.id=o.task_id
 WHERE o.task_id=? AND o.kind='message' AND o.status='sent'
 AND json_extract(o.origin,'$.chatId')=json_extract(t.origin,'$.chatId')
 AND json_extract(o.origin,'$.platform') IS json_extract(t.origin,'$.platform')
 AND json_extract(o.origin,'$.appId') IS json_extract(t.origin,'$.appId')
 AND coalesce(json_extract(o.origin,'$.isPrivate'),0)=coalesce(json_extract(t.origin,'$.isPrivate'),0)
 ORDER BY o.created,o.rowid`;

/** What a task actually told people: its result, or sent messages when it ended "[静默]". */
export function spokenResult(t: any): string {
 const result = String(t?.result || '').trim();
 if (result && !SILENT.test(result)) return result;
 const sent = (db.prepare(SENT_MESSAGES_SQL).all(t.id) as any[]).map(r => String(r.body)).join('\n\n').trim();
 return sent || result;
}

/** The person's request without the system's framing paragraphs. */
export function requestText(t: any) {
 const parts = String(t.prompt || '').split(/\n\n+/)
  .filter(p => !/^\s*【/.test(p) && !/^\s*对方(的任务说明|上传的文件)/.test(p));
 return clip(parts.join('\n') || t.prompt, 1500);
}

const MAX_TOOLS_LISTED = 8;
const MAX_LINKS = 6;

export function traces(t: any) {
 const out: string[] = [];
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

function placeOf(t: any, o: any, app: string, chatName: string) {
 if (o.cli) return t.space_id === 'guest' ? `命令行（成员 ${o.cliName || ''}）` : '命令行';
 if (!o.chatId) return '看板';
 if (o.isPrivate) return `${app}私聊`;
 return `${app}群「${chatName || o.chatId}」`;
}

function askerOf(t: any, o: any) {
 const byOwner = o.isOwner || (o.cli && t.space_id !== 'guest') || isDashboardOwner(o);
 return byOwner ? OWNER : o.cliName || o.senderName || o.senderId || '';
}

function outcomeOf(t: any, result: string) {
 if (t.status === 'blocked') return `没完成：${clip(t.error, 400)}${result ? `；已答复：${clip(result, 500)}` : ''}`;
 if (t.status === 'cancelled') return `已取消${result ? `；${clip(result, 600)}` : ''}`;
 return clip(result.replace(/^\s*(\[群内\]|【群内】)\s*/, ''), 1200);
}

function dropEpisode(taskId: string) {
 db.prepare('DELETE FROM episodes WHERE task_id=?').run(taskId);
 db.prepare('DELETE FROM episodes_fts WHERE task_id=?').run(taskId);
}

const leftTraces = (t: any) => extensionTraces(t).length > 0;

const UPSERT_EPISODE = `INSERT INTO episodes(task_id,scope,chat_id,place,asker,asker_id,cli_user,mode,status,title,request,outcome,traces,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(task_id) DO UPDATE SET scope=excluded.scope,chat_id=excluded.chat_id,place=excluded.place,
    asker=excluded.asker,asker_id=excluded.asker_id,cli_user=excluded.cli_user,mode=excluded.mode,
    status=excluded.status,title=excluded.title,request=excluded.request,outcome=excluded.outcome,
    traces=excluded.traces,updated=excluded.updated`;

/** Builds (or refreshes) the episode for one task. Tests, knowledge passes and silent rounds leave none. */
export function recordEpisode(taskId: string) {
 const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
 if (!t) return;
 const o = origin(t), result = spokenResult(t);
 const drop = () => dropEpisode(t.id);
 const kept = () => leftTraces(t);
 if (o.connectionGrantId || t.mode === 'distill' || o.test || o.sharedThread || o.ownerAnswerId || (t.executor === 'direct' && !kept())) return drop();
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
  try { recordEpisode(r.id); n++; } catch {}
 }
 return n;
}
