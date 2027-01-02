// Knowledge library SQLite schema, front-matter parsing, full-text search (trigram FTS5), reads, and overview.
import {dirname} from 'node:path';
import {db, now} from '../../store.ts';
import {readableScopes, type LibraryReader} from '../../access/disclosure.ts';

const docColumns = (db.prepare('PRAGMA table_info(documents)').all() as any[]).map(c => c.name);
const ADDED_COLUMNS: [string, string][] = [
 ['path', 'TEXT'],
 ['summary', "TEXT NOT NULL DEFAULT ''"],
 ['tags', "TEXT NOT NULL DEFAULT ''"],
 ['hash', 'TEXT'],
 ['kind', "TEXT NOT NULL DEFAULT 'page'"],
];
for (const [column, ddl] of ADDED_COLUMNS) {
 if (!docColumns.includes(column)) db.exec(`ALTER TABLE documents ADD COLUMN ${column} ${ddl}`);
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS documents_path ON documents(path) WHERE path IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(doc_id UNINDEXED,title,summary,tags,body,tokenize='trigram');
CREATE VIRTUAL TABLE IF NOT EXISTS kb_bi USING fts5(doc_id UNINDEXED,title,summary,tags,body,tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS kb_bi_delete AFTER DELETE ON documents BEGIN DELETE FROM kb_bi WHERE doc_id=OLD.id; END;`);

export const TEXT = new Set([
 '.md', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml', '.py', '.ts', '.tsx', '.js', '.mjs', '.sh', '.sql',
 '.html', '.css', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.r', '.ipynb', '.tex', '.bib',
]);
export const MAX_PAGE_CHARS = 400000;
export const FTS_BODY_CHARS = 400000;
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
export const READ_BODY_CHARS = 60000;
export const README = '/README.md';
const MAX_SEARCH_TERMS = 8;
const MIN_FTS_TERM_CHARS = 3; // trigram tokenizer cannot match shorter terms
const OVERVIEW_OVERFETCH = 8;
const MAX_BODY_BIGRAMS = 6000;
const escapeLike = (s: string) => '%' + s.replace(/[!%_]/g, '!$&') + '%';
const ftsQuote = (s: string) => '"' + s.replace(/"/g, '""') + '"';

/** Extracts 2-char CJK bigrams and 2-char alphanumeric tokens so 2-char queries hit kb_bi FTS5 directly. */
function biTokens(text: string, dedupe = false) {
 const s = String(text || '');
 const list: string[] = [];
 const seen = dedupe ? new Set<string>() : null;
 const push = (tok: string) => {
  if (seen) {
   if (seen.has(tok) || seen.size >= MAX_BODY_BIGRAMS) return;
   seen.add(tok);
  }
  list.push(tok);
 };
 for (const m of s.matchAll(/\p{Script=Han}{2,}/gu)) {
  const chars = [...m[0]];
  for (let i = 0; i < chars.length - 1; i++) push(chars[i] + chars[i + 1]);
 }
 for (const m of s.matchAll(/(?<![A-Za-z0-9])[A-Za-z0-9]{2}(?![A-Za-z0-9])/g)) {
  push(m[0].toLowerCase());
 }
 return list.join(' ');
}

// Backfill kb_bi once on existing databases that already hold indexed documents.
const docCount = Number((db.prepare('SELECT COUNT(*) n FROM documents WHERE path IS NOT NULL').get() as any)?.n || 0);
const biCount = docCount ? Number((db.prepare('SELECT COUNT(*) n FROM kb_bi').get() as any)?.n || 0) : 0;
if (docCount > 0 && biCount === 0) {
 const insertBi = db.prepare('INSERT INTO kb_bi(doc_id,title,summary,tags,body) VALUES(?,?,?,?,?)');
 for (const r of db.prepare('SELECT id,title,summary,tags,path,body FROM documents WHERE path IS NOT NULL').iterate() as Iterable<any>) {
  insertBi.run(r.id, biTokens(r.title), biTokens(r.summary), biTokens(`${r.tags || ''} ${r.path || ''}`), biTokens(String(r.body || '').slice(0, FTS_BODY_CHARS), true));
 }
}

export const httpError = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

/** Splits YAML-ish front matter (key: value lines) from the body; title falls back to the first `# ` heading. */
export function parse(text: string) {
 const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
 const meta: any = {};
 if (m) {
  for (const line of m[1].split('\n')) {
   const i = line.indexOf(':');
   if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
 }
 const body = m ? text.slice(m[0].length) : text;
 return {meta, body, title: meta.title || (body.match(/^#\s+(.+)$/m)?.[1] || '').trim()};
}

const one = (s: any) => String(s || '').replace(/\s*\n\s*/g, ' ').trim();
export function render(p: {id: string, title: string, summary: string, tags: string, source: string, body: string}) {
 return `---\nid: ${p.id}\ntitle: ${one(p.title)}\nsummary: ${one(p.summary)}\ntags: ${one(p.tags)}\nsource: ${one(p.source)}\nupdated: ${now()}\n---\n\n${p.body.trim()}\n`;
}

const UPSERT_DOCUMENT = 'INSERT INTO documents(id,space_id,title,body,source,version,updated,path,summary,tags,hash,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id,title=excluded.title,body=excluded.body,source=excluded.source,version=excluded.version,updated=excluded.updated,path=excluded.path,summary=excluded.summary,tags=excluded.tags,hash=excluded.hash,kind=excluded.kind';

export function index(
 row: {id: string, scope: string, path: string, title: string, summary: string, tags: string, body: string, source: string, kind: string, hash: string},
 versioned = true,
) {
 const old: any = db.prepare('SELECT version,body FROM documents WHERE id=?').get(row.id);
 // A page can return from disk with its original id after its live index row was removed.
 // History outlives that row, so take the next number from both sources.
 const changed = !old || old.body !== row.body;
 const last = changed && versioned
  ? Number(db.prepare('SELECT MAX(version) AS v FROM document_versions WHERE id=?').get(row.id)?.v || 0)
  : 0;
 const version = Math.max(old?.version || 0, last) + (changed ? 1 : 0);
 db.prepare(UPSERT_DOCUMENT)
  .run(row.id, row.scope, row.title, row.body, row.source, version, now(), row.path, row.summary, row.tags, row.hash, row.kind);
 if (versioned && row.kind === 'page' && changed) {
  db.prepare('INSERT INTO document_versions VALUES(?,?,?,?,?,?)').run(row.id, version, row.title, row.body, row.source, now());
 }
 db.prepare('DELETE FROM kb_fts WHERE doc_id=?').run(row.id);
 db.prepare('INSERT INTO kb_fts(doc_id,title,summary,tags,body) VALUES(?,?,?,?,?)')
  .run(row.id, row.title, row.summary, row.tags + ' ' + row.path, row.body.slice(0, FTS_BODY_CHARS));
 db.prepare('DELETE FROM kb_bi WHERE doc_id=?').run(row.id);
 db.prepare('INSERT INTO kb_bi(doc_id,title,summary,tags,body) VALUES(?,?,?,?,?)')
  .run(row.id, biTokens(row.title), biTokens(row.summary), biTokens(row.tags + ' ' + row.path), biTokens(row.body.slice(0, FTS_BODY_CHARS), true));
 return version;
}

/** Generated table of contents per scope, for humans and `cat /library/<scope>/INDEX.md`. */
export function indexContents(scope: string) {
 const all = db.prepare('SELECT path,title,summary,kind FROM documents WHERE space_id=? AND path IS NOT NULL ORDER BY path').all(scope) as any[];
 const counts = new Map<string, number>();
 for (const row of all) {
  if (/\/README\.md$/i.test(row.path)) counts.set(row.path.slice(0, -README.length), 0);
 }
 const rows = all.filter(row => {
  let visible = true;
  for (let dir = dirname(row.path); dir !== '.'; dir = dirname(dir)) {
   const count = counts.get(dir);
   if (count === undefined || row.path === dir + README) continue;
   counts.set(dir, count + 1);
   if (dir !== scope) visible = false;
  }
  return visible;
 });
 const groups = new Map<string, string[]>();
 for (const r of rows) {
  const n = r.path.endsWith(README) ? counts.get(dirname(r.path)) : 0;
  if (n) r.summary = `${r.summary ? r.summary + ' ' : ''}（目录入口，另含 ${n} 项）`;
  const rel = r.path.slice(scope.length + 1);
  const top = rel.includes('/') ? rel.split('/')[0] : '(根目录)';
  if (!groups.has(top)) groups.set(top, []);
  groups.get(top)!.push(`- [${r.title}](${rel})${r.summary ? ' — ' + r.summary : ''}${r.kind === 'asset' ? '（附件）' : ''}`);
 }
 const sections = [...groups].map(([g, l]) => `## ${g}\n\n${l.join('\n')}`).join('\n\n');
 return `# ${scope} 知识库目录\n\n自动生成，共 ${rows.length} 项。\n\n` + sections + '\n';
}

const out = (r: any) => ({...r, space_id: r.scope, path: '/library/' + r.path});

function buildSnippet(body: string, terms: string[]) {
 const lc = body.toLowerCase();
 for (const t of terms) {
  const idx = lc.indexOf(t.toLowerCase());
  if (idx < 0) continue;
  const start = Math.max(0, idx - 24);
  const end = Math.min(body.length, idx + t.length + 40);
  const hit = body.slice(idx, idx + t.length);
  const chunk = (start > 0 ? '…' : '') + body.slice(start, idx) + '【' + hit + '】' + body.slice(idx + t.length, end) + (end < body.length ? '…' : '');
  return chunk.replace(/\s+/g, ' ').trim();
 }
 return undefined;
}

export function kbSearch(space: LibraryReader, q: string, limit = 12, scope?: string) {
 const allowed = readableScopes(space).filter(s => !scope || s === scope);
 if (!allowed.length) return [];
 const marks = allowed.map(() => '?').join(',');
 const fields = 'd.id,d.space_id scope,d.path,d.title,d.summary,d.tags,d.kind,d.updated,length(d.body) characters';
 if (!q.trim()) {
  const recent = `SELECT ${fields} FROM documents d WHERE d.space_id IN (${marks}) AND d.path IS NOT NULL ORDER BY d.updated DESC LIMIT ?`;
  return (db.prepare(recent).all(...allowed, limit) as any[]).map(out);
 }
 const terms = q.trim().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TERMS);
 const long = terms.filter(t => [...t].length >= MIN_FTS_TERM_CHARS);
 const bi = terms.filter(t => [...t].length === 2);
 const tiny = terms.filter(t => [...t].length === 1);
 const poolLimit = Math.max(limit * 4, 32);
 const byId = new Map<string, {row: any; ftsRank: number; biRank: number; snippet?: string}>();
 const merge = (list: any[], source: 'fts' | 'bi' | 'like') => {
  for (const r of list) {
   const prev = byId.get(r.id);
   const rank = typeof r.rank === 'number' ? r.rank : 0;
   const {rank: _rank, hits: _hits, snippet, ...clean} = r;
   if (!prev) {
    byId.set(r.id, {
     row: clean,
     ftsRank: source === 'fts' ? rank : 0,
     biRank: source === 'bi' ? rank : 0,
     snippet: snippet || undefined,
    });
   } else {
    if (source === 'fts' && rank < prev.ftsRank) prev.ftsRank = rank;
    if (source === 'bi' && rank < prev.biRank) prev.biRank = rank;
    if (!prev.snippet && snippet) prev.snippet = snippet;
   }
  }
 };

 if (long.length) {
  try {
   const match = long.map(ftsQuote).join(' OR ');
   const rows = db.prepare(`SELECT ${fields},bm25(kb_fts,0,8,4,3,1) rank,snippet(kb_fts,4,'【','】','…',16) snippet
    FROM kb_fts JOIN documents d ON d.id=kb_fts.doc_id
    WHERE kb_fts MATCH ? AND d.space_id IN (${marks}) AND d.path IS NOT NULL
    ORDER BY rank LIMIT ?`)
    .all(match, ...allowed, poolLimit) as any[];
   merge(rows, 'fts');
  } catch {}
 }

 // Always run kb_bi for 2-char terms (e.g. 2-char Chinese words) even if long terms already filled limit.
 if (bi.length) {
  try {
   const match = bi.map(t => ftsQuote(t.toLowerCase())).join(' OR ');
   const rows = db.prepare(`SELECT ${fields},bm25(kb_bi,0,8,4,3,1) rank
    FROM kb_bi JOIN documents d ON d.id=kb_bi.doc_id
    WHERE kb_bi MATCH ? AND d.space_id IN (${marks}) AND d.path IS NOT NULL
    ORDER BY rank LIMIT ?`)
    .all(match, ...allowed, poolLimit) as any[];
   merge(rows, 'bi');
  } catch {}
 }

 // Controlled LIKE fallback only for 1-char terms or when indexed FTS returned fewer than limit (e.g. raw DB rows).
 if (tiny.length || byId.size < limit) {
  const hit = terms.map(() => "(CASE WHEN d.title LIKE ? ESCAPE '!' THEN 8 ELSE 0 END+CASE WHEN d.summary LIKE ? ESCAPE '!' THEN 4 ELSE 0 END+CASE WHEN d.tags LIKE ? ESCAPE '!' OR d.path LIKE ? ESCAPE '!' THEN 3 ELSE 0 END+CASE WHEN d.body LIKE ? ESCAPE '!' THEN 1 ELSE 0 END)").join('+');
  const anyMatch = terms.map(() => "(d.title LIKE ? ESCAPE '!' OR d.summary LIKE ? ESCAPE '!' OR d.tags LIKE ? ESCAPE '!' OR d.path LIKE ? ESCAPE '!' OR d.body LIKE ? ESCAPE '!')").join(' OR ');
  const likeParams = terms.flatMap(t => Array(5).fill(escapeLike(t)));
  const extra = db.prepare(`SELECT ${fields},(${hit}) hits FROM documents d
   WHERE d.space_id IN (${marks}) AND d.path IS NOT NULL AND (${anyMatch})
   ORDER BY hits DESC,d.updated DESC LIMIT ?`)
   .all(...likeParams, ...allowed, ...likeParams, poolLimit) as any[];
  merge(extra, 'like');
 }

 if (!byId.size) return [];
 const ids = [...byId.keys()];
 const bodies = new Map<string, string>();
 for (const b of db.prepare(`SELECT id,substr(body,1,40000) body FROM documents WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as any[]) {
  bodies.set(b.id, String(b.body || ''));
 }

 const lcTerms = terms.map(t => t.toLowerCase());
 const ranked = [...byId.values()].map(entry => {
  const r = entry.row;
  const title = String(r.title || '').toLowerCase();
  const summary = String(r.summary || '').toLowerCase();
  const tags = String(r.tags || '').toLowerCase();
  const path = String(r.path || '').toLowerCase();
  const body = bodies.get(r.id) || '';
  const bodyLc = body.toLowerCase();
  let matchedTerms = 0;
  let fieldScore = 0;
  for (const t of lcTerms) {
   let hit = 0;
   if (title.includes(t)) hit += 8;
   if (summary.includes(t)) hit += 4;
   if (tags.includes(t)) hit += 3;
   if (path.includes(t)) hit += 2;
   if (bodyLc.includes(t)) hit += 1;
   if (hit > 0) {
    matchedTerms++;
    fieldScore += hit;
   }
  }
  const bm25Boost = Math.min(6, Math.max(0, -entry.ftsRank) * 0.15) + Math.min(6, Math.max(0, -entry.biRank) * 0.15);
  const totalScore = matchedTerms * 6 + fieldScore + bm25Boost;
  const snippet = entry.snippet || buildSnippet(body, terms);
  return {row: snippet ? {...r, snippet} : r, totalScore, updated: String(r.updated || '')};
 }).sort((a, b) => b.totalScore - a.totalScore || b.updated.localeCompare(a.updated));

 return ranked.slice(0, limit).map(x => out(x.row));
}

function documentByPath(space: LibraryReader, raw: string, prefer?: string) {
 const path = raw.trim().replace(/^\/+/, '').replace(/^library\//, '');
 const byPath = db.prepare('SELECT * FROM documents WHERE path=?');
 const exact = byPath.get(path);
 if (exact) return exact;
 const readable = readableScopes(space);
 const first = [prefer, space].filter((s): s is string => typeof s === 'string' && readable.includes(s));
 for (const scope of new Set([...first, ...readable])) {
  const row = byPath.get(`${scope}/${path}`);
  if (row) return row;
 }
 return null;
}

export function kbRead(space: LibraryReader, input: {id?: string, path?: string}, prefer?: string) {
 const id = input.id ? String(input.id).trim() : '';
 let row: any = null;
 if (id && !id.includes('/')) row = db.prepare('SELECT * FROM documents WHERE id=?').get(id);
 const path = id.includes('/') ? id : input.path;
 if (!row && path) row = documentByPath(space, String(path), prefer);
 if (!row || !readableScopes(space).includes(row.space_id)) {
  throw httpError('资料不存在或无权读取（id 用检索结果里的 id；path 如 /library/<范围>/<路径>）', 404);
 }
 const body = row.body.length > READ_BODY_CHARS
  ? row.body.slice(0, READ_BODY_CHARS) + `\n\n…（共 ${row.body.length} 字，后文用 bash 读取 /library/${row.path}）`
  : row.body;
 return {
  id: row.id, scope: row.space_id, space_id: row.space_id, path: '/library/' + row.path, title: row.title,
  summary: row.summary, tags: row.tags, source: row.source, version: row.version, updated: row.updated, kind: row.kind, body,
 };
}

function bundled(path: string, readmes: Set<string>) {
 const parts = path.split('/');
 for (let i = parts.length - 1; i >= 2; i--) {
  const dir = parts.slice(0, i).join('/');
  if (readmes.has(dir) && path !== dir + README) return true;
 }
 return false;
}

function readmeDirs() {
 const rows = db.prepare("SELECT path FROM documents WHERE path LIKE '%/README.md'").all() as any[];
 return new Set(rows.map(r => r.path.slice(0, -README.length)));
}

export function kbOverview(space: LibraryReader, limit = 60) {
 const readmes = readmeDirs();
 const scopes = readableScopes(space);
 const marks = scopes.map(() => '?').join(',');
 const sql = `SELECT space_id scope,path,title,summary FROM documents WHERE kind='page' AND path IS NOT NULL AND space_id IN (${marks}) ORDER BY updated DESC LIMIT ?`;
 const rows = db.prepare(sql).all(...scopes, limit * OVERVIEW_OVERFETCH) as any[];
 return rows.filter(r => !bundled(r.path, readmes)).slice(0, limit).map(out);
}
