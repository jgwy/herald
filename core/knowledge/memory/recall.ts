import {t as tr} from '../../i18n/context.ts';
// Explicit memory lookup and audience-filtered retrieval.
import {db} from '../../store.ts';
import {webHistoryFilter} from '../../auth/web-task.ts';
import {scoreEpisode} from './ranking.ts';
import {AGENT, OWNER, TZ_LABEL, profile, tzOffset} from '../../profile.mjs';
import {clip, episodeScope, origin, recallScopes, requestText, sg, spokenResult, traces} from './episodes.ts';

const STOP_WORDS = '说的 似乎 无法 完了 上次 一下 一个 这个 那个 什么 怎么 怎样 为什么 为啥 现在 还是 可以 是否 我们 你们 他们 自己 没有 不是 就是 然后 但是 因为 所以 如果 已经 知道 看看 帮我 一起 这些 那些 之前 刚才 还有 时候 东西 问题 情况 这样 那样 需要 应该 能不能 有没有 好的 谢谢 收到 同学 后来 怎么样 能用 解决 处理 结果 进展 大家 老师 请问 麻烦';
const STOP = new Set([
 ...STOP_WORDS.split(' '),
 ...'about also and are can could did does for from have how into please tell that the their there these this those what when where which who will with would you your'.split(' '),
 ...[AGENT, AGENT.toLowerCase(), OWNER, profile.owner.nickname].filter(Boolean),
]);
const seg = new Intl.Segmenter('zh', {granularity: 'word'});
const PARTICLES = '的了是在和与及说问也都就又要把被让给对向从到我你他她它这那吗呢吧啊么个呀哦嗯';

/** Distinct keywords of a message: Chinese words of 2+ characters, and ids/names of 3+ letters or digits.
 * Keeps a balanced quota of 2-char CJK words and longer tokens so long identifiers do not evict short names/projects. */
export function keywords(text: string, max = 14) {
 const s = String(text || '').replace(/<at[^>]*>[^<]*<\/at>/g, ' ').replace(/https?:\/\/\S+/g, ' ').slice(0, 4000);
 const words = new Set<string>();
 for (const m of s.match(/[A-Za-z0-9][\w.-]{2,}/g) || []) {
  const token=m.toLowerCase().replace(/[.-]+$/,'');
  if (token.length>=3 && !STOP.has(token)) words.add(token);
 }
 if (!/\p{Script=Han}/u.test(s)) return [...words].slice(0,max);
 let run = '';
 const flush = () => { if (run.length >= 2 && run.length <= 6 && !STOP.has(run)) words.add(run); run = ''; };
 for (const w of seg.segment(s)) {
  const x = w.segment.trim();
  if (w.isWordLike && /^[一-鿿]$/.test(x) && !PARTICLES.includes(x)) { run += x; continue; }
  flush();
  if (w.isWordLike && /[一-鿿]/.test(x) && x.length >= 2 && !STOP.has(x)) words.add(x);
 }
 flush();
 const all = [...words];
 const shortTerms = all.filter(w => [...w].length < 3);
 const longTerms = all.filter(w => [...w].length >= 3).sort((a, b) => [...b].length - [...a].length);
 if (!shortTerms.length) return longTerms.slice(0, max);
 if (!longTerms.length) return shortTerms.slice(0, max);
 const shortQuota = Math.min(shortTerms.length, Math.max(1, Math.floor(max / 2)));
 const longQuota = Math.min(longTerms.length, max - shortQuota);
 const extraShort = Math.min(shortTerms.length - shortQuota, max - shortQuota - longQuota);
 const pickedLong = longTerms.slice(0, longQuota);
 const pickedShort = shortTerms.slice(0, shortQuota + extraShort);
 const out: string[] = [];
 const n = Math.max(pickedLong.length, pickedShort.length);
 for (let i = 0; i < n && out.length < max; i++) {
  if (i < pickedLong.length) out.push(pickedLong[i]);
  if (out.length < max && i < pickedShort.length) out.push(pickedShort[i]);
 }
 return out;
}

const MIN_FTS_TERM_CHARS = 3;
const FTS_CANDIDATE_LIMIT = 160;
const SHORT_CANDIDATE_LIMIT = 120;
const MAX_SHORT_LIKE_TERMS = 6;
const escapeLike = (s: string) => '%' + s.replace(/[!%_]/g, '!$&') + '%';
const ftsQuote = (s: string) => '"' + s.replace(/"/g, '""') + '"';

interface EpisodeFilterOpts {
 explicit?: boolean;
 chatId?: string | null;
 sinceIso?: string | null;
 untilIso?: string | null;
 who?: string | null;
}

function episodeWhere(scopes: string[], t: any, opts: EpisodeFilterOpts = {}) {
 // Even an internal caller can only narrow the task's permitted read scopes.
 const allowed = new Set(recallScopes(t));
 scopes = scopes.filter(scope => allowed.has(scope));
 const user = t.space_id === 'guest' ? origin(t).cliUser : null;
 const filter = webHistoryFilter(t, 'task_id');
 // A scheduled or blocked task can be cancelled, resumed or completed outside
 // the original recording path. Do not attach an obsolete result on a new turn.
 const clauses = [
  `episodes.scope IN (${scopes.map(() => '?').join(',')})`,
  'episodes.task_id!=?',
  'EXISTS (SELECT 1 FROM tasks source WHERE source.id=episodes.task_id AND source.status=episodes.status)',
  `(${filter.sql})`,
 ];
 const params: any[] = [...scopes, t.id, ...filter.params];
 if (!opts.explicit) clauses.push("episodes.status!='cancelled'");
 if (user) { clauses.push('episodes.cli_user=?'); params.push(user); }
 if (opts.chatId) { clauses.push('episodes.chat_id=?'); params.push(opts.chatId); }
 if (opts.sinceIso) { clauses.push('episodes.created>=?'); params.push(opts.sinceIso); }
 if (opts.untilIso) { clauses.push('episodes.created<?'); params.push(opts.untilIso); }
 if (opts.who) { clauses.push("episodes.asker LIKE ? ESCAPE '!'"); params.push(escapeLike(opts.who)); }
 return {where: clauses.join(' AND '), params};
}

export function searchCandidates(scopes: string[], t: any, kws: string[], opts: EpisodeFilterOpts & {limit?: number} = {}) {
 if (!scopes.length || !kws.length) return [];
 const {where, params} = episodeWhere(scopes, t, opts);
 const ftsLimit = opts.limit ?? FTS_CANDIDATE_LIMIT;
 const shortLimit = Math.min(opts.limit ?? SHORT_CANDIDATE_LIMIT, SHORT_CANDIDATE_LIMIT);
 const longKws = kws.filter(k => [...k].length >= MIN_FTS_TERM_CHARS);
 const shortKws = kws.filter(k => [...k].length < MIN_FTS_TERM_CHARS).slice(0, MAX_SHORT_LIKE_TERMS);
 const seen = new Set<string>();
 const rows: any[] = [];
 const add = (list: any[]) => {
  for (const r of list) {
   if (seen.has(r.task_id)) continue;
   seen.add(r.task_id);
   rows.push(r);
  }
 };

 // Prefer episodes_fts (trigram) for 3+ char terms so large tables never get scanned into JS.
 if (longKws.length) {
  try {
   const match = longKws.map(ftsQuote).join(' OR ');
   const sql = `WITH fts(fts_task_id,fts_rank) AS (
    SELECT task_id,bm25(episodes_fts) FROM episodes_fts WHERE episodes_fts MATCH ?
   )
   SELECT episodes.* FROM fts JOIN episodes ON episodes.task_id=fts.fts_task_id
   WHERE ${where} ORDER BY fts.fts_rank,episodes.created DESC LIMIT ?`;
   add(db.prepare(sql).all(match, ...params, ftsLimit) as any[]);
  } catch {}
 }

 // Trigram FTS5 cannot match 1-2 char terms (e.g. 2-char Chinese names/projects): run a bounded LIKE supplement.
 if (shortKws.length) {
  const termMatch = "(episodes.title LIKE ? ESCAPE '!' OR episodes.request LIKE ? ESCAPE '!' OR episodes.outcome LIKE ? ESCAPE '!' OR episodes.traces LIKE ? ESCAPE '!' OR episodes.asker LIKE ? ESCAPE '!' OR episodes.place LIKE ? ESCAPE '!')";
  const shortWhere = shortKws.map(() => termMatch).join(' OR ');
  const priority = shortKws.map(() => "(CASE WHEN episodes.title LIKE ? ESCAPE '!' THEN 3 ELSE 0 END+CASE WHEN episodes.asker LIKE ? ESCAPE '!' OR episodes.place LIKE ? ESCAPE '!' THEN 2 ELSE 0 END)").join('+');
  const likeParams = shortKws.flatMap(k => Array(6).fill(escapeLike(k)));
  const prioParams = shortKws.flatMap(k => Array(3).fill(escapeLike(k)));
  const sql = `SELECT episodes.* FROM episodes WHERE ${where} AND (${shortWhere})
   ORDER BY (${priority}) DESC,episodes.created DESC LIMIT ?`;
  add(db.prepare(sql).all(...params, ...likeParams, ...prioParams, shortLimit) as any[]);
 }

 return rows;
}

export function recentEpisodes(scopes: string[], t: any, limit: number, opts: EpisodeFilterOpts = {}) {
 if (!scopes.length) return {total: 0, rows: [] as any[]};
 const {where, params} = episodeWhere(scopes, t, opts);
 const rows = db.prepare(`SELECT episodes.* FROM episodes WHERE ${where} ORDER BY episodes.created DESC LIMIT ?`)
  .all(...params, limit) as any[];
 const total = rows.length < limit
  ? rows.length
  : Number((db.prepare(`SELECT COUNT(*) n FROM episodes WHERE ${where}`).get(...params) as any)?.n || rows.length);
 return {total, rows};
}

const MIN_ID_CHARS = 4;

function openTask(t: any) {
 const callRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind='tool/call' ORDER BY id DESC LIMIT 5").all(t.id) as any[];
 const latestCalls = callRows.reverse().map(c => clip(c.text, 240));
 return {
  space_id: episodeScope(t), id: t.id.slice(0, 8), when: `${sg(t.created)} ${TZ_LABEL}`, status: t.status, executor: t.executor,
  title: clip(t.title, 120), request: requestText(t), traces: traces(t), latestCalls,
  note: tr('The task is still active. Its current state, request and recent calls are shown. Use schedule_wake to check again later.','这项还没结束，所以还没有记忆：上面是它现在的状态、请求和最近的工具调用；要等它的结果，用 schedule_wake 过一会儿再查'),
 };
}

function recallOne(task: any, b: any, scopes: string[], user: any) {
 const prefix = String(b.id).trim().replace(/^#/, '');
 const notFound = () => Object.assign(new Error(tr('Memory not found or unavailable in this workspace.','没有这条记忆，或当前场景不能读')), {statusCode: 404});
 if (prefix.length < MIN_ID_CHARS || prefix.length > 36) throw notFound();
 const filter=webHistoryFilter(task,'id');
 const matches=db.prepare(`SELECT id,space_id,origin FROM tasks WHERE id LIKE ? ESCAPE '!' AND mode!='distill' AND ${filter.sql} ORDER BY length(id)`);
 let id:string|undefined;
 for(const row of matches.iterate(prefix.replace(/[!%_]/g,'!$&')+'%',...filter.params) as Iterable<any>){
  const o=origin(row);
  if(o.test||o.connectionGrantId||o.sharedThread||o.ownerAnswerId||!scopes.includes(episodeScope(row))||(user&&o.cliUser!==user))continue;
  if(row.id===prefix){id=row.id;break;}
  if(id)throw notFound();
  id=row.id;
 }
 if(!id)throw notFound();
 const full:any=db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 if(!['complete','cancelled','blocked','scheduled'].includes(full.status))return openTask(full);
 const e:any=db.prepare('SELECT * FROM episodes WHERE task_id=?').get(id);
 if(!e&&['blocked','scheduled'].includes(full.status))return openTask(full);
 if(!e || !scopes.includes(e.scope) || (user && e.cli_user !== user))throw notFound();
 const callRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind='tool/call' ORDER BY id LIMIT 40").all(e.task_id) as any[];
 const calls = callRows.map(c => clip(c.text, 240));
 return {
  space_id: e.scope, id: e.task_id.slice(0, 8), when: `${sg(e.created)} ${TZ_LABEL}`, place: e.place, asker: e.asker, status: full.status,
  request: clip(full.prompt, 4000), answer: clip(spokenResult(full), 6000), error: full.error ? clip(full.error, 1000) : undefined,
  traces: e.status===full.status?e.traces:traces(full), toolCalls: calls,
 };
}

function localMidnight(day: any) {
 const utc = Date.parse(String(day) + 'T00:00:00Z');
 return new Date(utc - tzOffset(new Date(utc)) * 60e3);
}

export function recall(w: any, b: any) {
 const t = w.task, scopes = recallScopes(t), user = t.space_id === 'guest' ? origin(t).cliUser : null;
 if (b?.id) return recallOne(t, b, scopes, user);
 const limit = Math.min(30, Math.max(1, Number(b?.limit) || 10));
 const only = b?.scope ? [String(b.scope)].filter(s => scopes.includes(s)) : scopes;
 if (b?.scope && !only.length) throw Object.assign(new Error(tr('This workspace cannot recall events in {scope}.','当前场景不能回忆 {scope} 的事',{scope:b.scope})), {statusCode: 403});
 const chatId=origin(t).chatId;
 const dayStart = (d: any) => localMidnight(d).toISOString();
 const dayEnd = (d: any) => new Date(localMidnight(d).getTime() + 86400e3).toISOString();
 const filterOpts: EpisodeFilterOpts = {
  explicit: true,
  chatId: b?.chat && chatId ? chatId : null,
  sinceIso: b?.since ? dayStart(b.since) : null,
  untilIso: b?.until ? dayEnd(b.until) : null,
  who: b?.who ? String(b.who) : null,
 };
 const rawQuery = String(b?.query || '').trim();
 const extracted = keywords(rawQuery);
 const kws = extracted.length ? extracted : (rawQuery && [...rawQuery].length <= 20 ? [rawQuery.toLowerCase()] : []);
 let count = 0;
 let selected: any[] = [];
 if (kws.length) {
  const pool = searchCandidates(only, t, kws, {...filterOpts, limit: Math.max(limit * 6, FTS_CANDIDATE_LIMIT)});
  const ranked = pool.map(e => ({e, s: scoreEpisode(e, kws, chatId || null, 'search')})).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.e);
  count = ranked.length;
  selected = ranked.slice(0, limit);
 } else {
  const {total, rows} = recentEpisodes(only, t, limit, filterOpts);
  count = total;
  selected = rows;
 }
 const items = selected.map(e => ({
  space_id: e.scope, id: e.task_id.slice(0, 8), when: sg(e.created), place: e.place, asker: e.asker, status: e.status,
  title: e.title, outcome: clip(e.outcome, 300), traces: clip(e.traces, 200),
 }));
 return {
  count, items,
  hint: count ? tr('Use an ID to read the original request, complete answer and tool calls.','用 id 读一条的全文（原始请求、完整答复、工具调用）') : tr('No matches. Try a name, project or reference ID, or remove the date and scope filters.','没找到：换个关键词（人名、项目名、记录编号），或去掉日期/范围条件'),
 };
}
