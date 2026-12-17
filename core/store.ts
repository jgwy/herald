// Control database, sealed credentials, settings and the scene (space) model.
// Every other server module imports from here; keep the exported names stable.
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, readFileSync, existsSync} from 'node:fs';
import {randomBytes, createCipheriv, createDecipheriv, createHash} from 'node:crypto';
import {join} from 'node:path';
import {AGENT, OWNER, TZ, profile, tzOffset} from './profile.mjs';
import {isSupervisor} from './access/who.ts';
import {allChannels, botChannels, channelOf} from './channel.ts';

export const root = process.env.HERALD_DATA || '/srv/herald';
for (const dir of ['control', 'control/claude-sessions', 'spaces', 'snapshots', 'chambers']) {
 mkdirSync(join(root, dir), {recursive: true, mode: 0o700});
}

export const keyPath = process.env.HERALD_KEY || '/etc/herald/master.key';
if (!existsSync(keyPath)) throw new Error('缺少独立主密钥文件 HERALD_KEY');
const master = readFileSync(keyPath);
if (master.length !== 32) throw new Error('主密钥长度错误');

export const db = new DatabaseSync(join(root, 'control', 'herald.sqlite'));

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin(id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, password TEXT NOT NULL,
 totp TEXT NOT NULL, last_counter INTEGER NOT NULL DEFAULT -1, recovery TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS credentials(space_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, updated TEXT NOT NULL,
 PRIMARY KEY(space_id, kind));
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), title TEXT NOT NULL,
 prompt TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL, origin TEXT NOT NULL DEFAULT '{}', session_id TEXT,
 result TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, approved TEXT,
 next_wake TEXT, container TEXT, attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
 source TEXT NOT NULL, version INTEGER NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS document_versions(id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
 source TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY(id, version));
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT, task_id TEXT, kind TEXT NOT NULL,
 message TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY, task_id TEXT, space_id TEXT, provider TEXT NOT NULL, month TEXT NOT NULL,
 reserved REAL NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
 output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS worker_tokens(token TEXT PRIMARY KEY, task_id TEXT NOT NULL, space_id TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, body TEXT NOT NULL, answer TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkpoints(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, executor TEXT NOT NULL,
 kind TEXT NOT NULL, text TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, tool TEXT NOT NULL, status TEXT NOT NULL,
 result TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, task_id TEXT, origin TEXT NOT NULL, body TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', error TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chats(app_id TEXT NOT NULL, chat_id TEXT NOT NULL, space_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL DEFAULT 'group', member INTEGER NOT NULL DEFAULT 0, cursor TEXT, polled TEXT, poll_error TEXT NOT NULL DEFAULT '',
 last_message TEXT, PRIMARY KEY(app_id, chat_id));
CREATE TABLE IF NOT EXISTS chat_messages(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, app_id TEXT NOT NULL, chat_id TEXT NOT NULL,
 message_id TEXT NOT NULL, sender_id TEXT NOT NULL DEFAULT '', sender_name TEXT NOT NULL DEFAULT '',
 sender_type TEXT NOT NULL DEFAULT 'user', text TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', reply_to TEXT, thread_id TEXT,
 created TEXT NOT NULL, source TEXT NOT NULL, addressed INTEGER NOT NULL DEFAULT 0, for_owner INTEGER NOT NULL DEFAULT 0, task_id TEXT);
CREATE TABLE IF NOT EXISTS agents(app_id TEXT NOT NULL, open_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
 seen TEXT NOT NULL, messages INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(app_id, open_id));
`);

/** Adds the listed columns to a table when they are missing (SQLite has no ADD COLUMN IF NOT EXISTS). */
function addColumns(table: string, columns: [string, string][]) {
 const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map(c => c.name));
 for (const [column, ddl] of columns) {
  if (!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
 }
}
// The default covers rows inserted without an executor.
addColumns('tasks', [
 ['executor', "TEXT NOT NULL DEFAULT 'claude-code'"],
 ['taint', "TEXT NOT NULL DEFAULT '[]'"],
 ['session_key', 'TEXT'],
 ['pending_schedule', 'TEXT'],
 ['usage', 'TEXT'],
 // Last broker call of the running attempt (liveness patrol) and when that attempt started (run limit).
 ['heartbeat_at', 'TEXT'],
 ['run_started', 'TEXT'],
 // Which process drives a running task, so a restarted control service can re-attach to it instead of stopping it.
 ['driver_pid', 'INTEGER'],
 // Absolute deadline of the current CLI attempt, retained across service restarts.
 ['cli_deadline', 'INTEGER'],
]);
// What a metered call was billed in (ISO code; the relaying harness's connection decides, harnesses backfill old rows).
addColumns('usage', [
 ['currency', "TEXT NOT NULL DEFAULT ''"],
]);
addColumns('chat_messages', [
 ['handled', 'TEXT'],
 ['implicit', 'INTEGER NOT NULL DEFAULT 0'],
]);
addColumns('outbox', [
 ['platform_message_id', 'TEXT'],
 ['kind', "TEXT NOT NULL DEFAULT 'result'"],
 ['ref', 'TEXT'],
 ['sent', 'TEXT'],
 ['attachments', 'TEXT'],
 ['rich', 'TEXT'],
 // A message the task prepared ahead and timed (send_message at): not delivered before this ISO time.
 ['not_before', 'TEXT'],
 // Sends that got no answer, retried with backoff on channels that deliver idempotently (connectors.ts).
 ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
 ['retry_at', 'TEXT'],
]);
// Scene model: platform = 'feishu' | 'qq' | NULL (private/shared); position = order in the dashboard.
addColumns('spaces', [
 ['platform', 'TEXT'],
 ['position', 'INTEGER'],
]);

// Indexes for the lookups the dashboard and runtime do on every request / poll.
db.exec(`
CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(app_id, chat_id, created);
CREATE INDEX IF NOT EXISTS tasks_created ON tasks(created);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated);
CREATE INDEX IF NOT EXISTS tasks_cli_created ON tasks(json_extract(origin,'$.cliUser'),created)
 WHERE json_extract(origin,'$.cliUser') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_cli_active ON tasks(json_extract(origin,'$.cliUser'))
 WHERE status IN ('queued','running') AND json_extract(origin,'$.cli')=1;
CREATE INDEX IF NOT EXISTS worker_tokens_task ON worker_tokens(task_id);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_test_session ON tasks(session_key) WHERE json_extract(origin,'$.test')=1;
CREATE INDEX IF NOT EXISTS checkpoints_task ON checkpoints(task_id, id);
CREATE INDEX IF NOT EXISTS outbox_task ON outbox(task_id, created);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS operations_task ON operations(task_id, created);
CREATE INDEX IF NOT EXISTS questions_task ON questions(task_id);
`);

// ---------------------------------------------------------------------------------------------
// Primitives: sealing, settings, credentials, time
// ---------------------------------------------------------------------------------------------

/** AES-256-GCM with the master key; output is base64(iv | ciphertext | tag). */
export function seal(value: any) {
 const iv = randomBytes(12);
 const cipher = createCipheriv('aes-256-gcm', master, iv);
 return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function unseal(value: string) {
 const bytes = Buffer.from(value, 'base64');
 const decipher = createDecipheriv('aes-256-gcm', master, bytes.subarray(0, 12));
 decipher.setAuthTag(bytes.subarray(-16));
 return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
}

export function hash(s: string) {
 return createHash('sha256').update(s).digest('hex');
}

export function getSetting(key: string, fallback: any = null) {
 const row: any = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
 return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(key: string, value: any) {
 db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
}

/** Decrypted credential of a space, or null. Never send the result to the dashboard as-is. */
export function credential(space: string, kind: string) {
 const row: any = db.prepare('SELECT value FROM credentials WHERE space_id=? AND kind=?').get(space, kind);
 return row ? unseal(row.value) : null;
}

/** Inserts or replaces a sealed credential. */
export function saveCredential(space: string, kind: string, value: any) {
 db.prepare(`INSERT INTO credentials VALUES(?,?,?,?)
  ON CONFLICT(space_id, kind) DO UPDATE SET value=excluded.value, updated=excluded.updated`).run(space, kind, seal(value), now());
}

export const now = () => new Date().toISOString();
export const monthKey = () =>
 new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit'}).format(new Date());
/** Midnight on the first of this month in the configured time zone, as a UTC ISO string. */
export const monthStart = () => { const utc = Date.parse(monthKey() + '-01T00:00:00Z'); return new Date(utc - tzOffset(new Date(utc)) * 60e3).toISOString(); };

// ---------------------------------------------------------------------------------------------
// Events and owner notifications
// ---------------------------------------------------------------------------------------------

/** Called after every event; the dashboard's SSE stream subscribes here. */
export const listeners = new Set<(kind: string) => void>();

function queueNotice(task: string, origin: any, body: string) {
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,kind) VALUES(?,?,?,?,?,?)')
  .run(randomBytes(16).toString('hex'), task, JSON.stringify(origin), body, now(), 'notice');
}

export function event(kind: string, message: string, space: string | null = null, task: string | null = null) {
 db.prepare('INSERT INTO events(space_id,task_id,kind,message,created) VALUES(?,?,?,?,?)').run(space, task, kind, message, now());
 for (const listener of listeners) {
  try { listener(kind); } catch { /* a broken dashboard stream must not break the caller */ }
 }

 // Questions and blocks (and completions of dashboard tasks) are pushed to the owner. Recoveries are not: the task carries
 // on by itself after a restart, and a block that needs him is reported as a block.
 if (!task || !['question', 'blocked', 'complete'].includes(kind)) return;
 const row: any = db.prepare("SELECT title,origin,mode FROM tasks WHERE id=? AND mode!='distill'").get(task);
 if (!row) return;
 const o = JSON.parse(row.origin || '{}');
 // CLI requests are followed in the terminal; origin.silent (e.g. an extension's own channel) reports completion itself.
 if (o.cli || o.test || (o.silent && kind === 'complete')) return;
 const fromDashboard = o.platform === 'dashboard';
 const ownChat = o.isPrivate && o.isOwner;
 if (kind === 'complete' && !fromDashboard) return;
 // The owner already sees blocks in his own chat (and Q&A blocks are not worth a ping).
 if (kind === 'blocked' && (ownChat || row.mode === 'qa') && !fromDashboard) return;

 const body = `${AGENT}：${message}\n${row.title || ''}\n问我「这个任务怎么了」我会查给你。`;
 const platform = String(o.platform || '');

 // Company tasks notify through that company's own bot where it can message the owner directly (Channel.ownerDM); only
 // global tasks use the supervisor's private chat.
 const company = o.configSpace && o.configSpace !== 'private' ? credential(o.configSpace, platform) : null;
 if (company?.enabled && !isSupervisor(o.configSpace, platform, company.appId) && channelOf(platform)?.ownerDM) {
  queueNotice(task, {platform, configSpace: o.configSpace, appId: company.appId, senderId: company.ownerId, chatId: null,
   openId: company.ownerId, isPrivate: true, ownerDM: true}, body);
  return;
 }
 const kinds = botChannels(), bots = db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(() => '?').join(',') || "''"}) ORDER BY space_id`).all(...kinds) as any[];
 for (const bot of bots) {
  const c = credential(bot.space_id, bot.kind);
  if (!c?.enabled || !c.privateChatId || !isSupervisor(bot.space_id, bot.kind, c.appId)) continue;
  queueNotice(task, {platform: bot.kind, configSpace: bot.space_id, appId: c.appId, senderId: c.ownerId, chatId: c.privateChatId,
   isPrivate: true, privateOnly: true}, body);
  break;
 }
}

// ---------------------------------------------------------------------------------------------
// Collaboration settings
// ---------------------------------------------------------------------------------------------

const collabDefaults = {
 aliases: [...new Set([AGENT, OWNER, profile.owner.nickname, ...(profile.owner.aliases || [])].filter(Boolean))], implicitReplies: true, ambientMinutes: 10, ambientDailyMax: 30, episodeMinutes: 30, pollSeconds: 90,
 maxParallel: 4, botRepliesPerHour: 20, contextMessages: 20, rotateTokens: 150000, ackEmoji: 'GLANCE', okEmoji: 'Get', socialEmoji: 'OBSESSED', qaEffort: 'low',
 workEffort: 'medium', maxOutputTokens: 16000, compactMinutes: 50, compactMinTokens: 30000,
};
export const collabSettings = () => {
 return {...collabDefaults, ...getSetting('collab', {})};
};

export function sessionGeneration(base: string) {
 return getSetting('sessionGen', {})[base] || 0;
}

/** Older CLI versions could append a test turn to the same native session as a real one. */
export function sessionContainsTest(key: string | null) {
 return !!key && !!db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND json_extract(origin,'$.test')=1 LIMIT 1").get(key);
}

export function rotateSession(base: string) {
 const generations = getSetting('sessionGen', {});
 generations[base] = (generations[base] || 0) + 1;
 setSetting('sessionGen', generations);
 return generations[base];
}

// ---------------------------------------------------------------------------------------------
// Owner's standing instructions (prompt data; who may set them: core/access/policy.ts)
// ---------------------------------------------------------------------------------------------

/** Standing instructions the owner gave in plain words; injected into every matching task's system prompt. */
export function ownerRules(space: string, chatId?: string | null): any[] {
 return (getSetting('ownerRules', []) || []).filter((r: any) => r.scope === 'all' || r.scope === space || (chatId && r.scope === chatId));
}

// ---------------------------------------------------------------------------------------------
// Scene model
// ---------------------------------------------------------------------------------------------

/** A connection card id: a channel's id, 'gitlab', or an extension's or harness's card. */
export type Connector = string;
/** Connector cards added by extensions (extensions.ts): id and the scenes (space kinds or ids, or 'all') that show it. */
export const extraConnectors: {id: string, scenes: string[] | 'all', order?: 'first' | 'last'}[] = [];
/** A scene's platform: the id of its primary channel (channels/<id>/). */
export type Platform = string;

export interface Space {
 id: string;
 name: string;
 kind: 'private' | 'shared' | 'company' | 'guest';
 platform: Platform | null;
 position: number;
 created: string;
}

/**
 * Connectors a scene can configure. The executor login lives in the private scene only; a company scene has exactly one chat
 * platform; GitLab is offered to Feishu companies that already have one configured, and to profile.gitlab.scene.
 */
export function connectorsFor(space: Pick<Space, 'id' | 'kind' | 'platform'>, hasGitlab: boolean): Connector[] {
 const extra = extraConnectors.filter(c => c.scenes === 'all' || c.scenes.includes(space.kind) || c.scenes.includes(space.id)).map(c => c.id);
 // Cards that ask to come first (harnesses), the core's, the others in load order, then those that ask to come last.
 const order = new Map(extraConnectors.map(c => [c.id, c.order]));
 const rank = (c: string) => order.get(c) === 'first' ? 0 : order.get(c) === 'last' ? 2 : 1;
 return [...coreConnectors(space, hasGitlab), ...extra].map((c, i) => [c, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([c]) => c);
}
function coreConnectors(space: Pick<Space, 'id' | 'kind' | 'platform'>, hasGitlab: boolean): Connector[] {
 if (space.kind === 'private' || space.kind === 'shared' || space.kind === 'guest') return [];
 // The scene's own channel, GitLab where configured, then channels that are extra entries of this platform (e.g. WeChat
 // on a Feishu company: its tasks use that company's tools and knowledge).
 const all = allChannels(), own = all.filter(c => c.scenes.primary && c.id === space.platform).map(c => c.id);
 const also = all.filter(c => c.scenes.alsoOn?.includes(String(space.platform))).map(c => c.id);
 const git = hasGitlab || space.id === profile.gitlab.scene ? ['gitlab'] : [];
 return [...own, ...git, ...also];
}

/** All scenes in dashboard order, each with its derived connectors. */
export function listSpaces(): (Space & {connectors: Connector[]})[] {
 const gitlab = new Set((db.prepare("SELECT space_id FROM credentials WHERE kind='gitlab'").all() as any[]).map(r => r.space_id));
 const spaces = db.prepare('SELECT id,name,kind,platform,position,created FROM spaces ORDER BY position, created').all() as any[];
 return spaces.map(s => ({...s, connectors: connectorsFor(s, gitlab.has(s.id))}));
}

/** One scene with its connectors, or null. */
export function getSpace(id: string): (Space & {connectors: Connector[]}) | null {
 const s: any = db.prepare('SELECT id,name,kind,platform,position,created FROM spaces WHERE id=?').get(id);
 if (!s) return null;
 const hasGitlab = !!db.prepare("SELECT 1 FROM credentials WHERE space_id=? AND kind='gitlab'").get(id);
 return {...s, connectors: connectorsFor(s, hasGitlab)};
}

export function nextSpacePosition() {
 const r: any = db.prepare('SELECT COALESCE(MAX(position),0) p FROM spaces').get();
 return r.p + 1;
}

// ---------------------------------------------------------------------------------------------
// Seed data and migrations (all idempotent; safe on every start)
// ---------------------------------------------------------------------------------------------

for (const [id, name, kind, position] of [['private', '个人全局记忆', 'private', 1], ['shared', '共同知识', 'shared', 2]] as const) {
 db.prepare('INSERT OR IGNORE INTO spaces(id,name,kind,created,platform,position) VALUES(?,?,?,?,NULL,?)').run(id, name, kind, now(), position);
 mkdirSync(join(root, 'spaces', id, 'workspace'), {recursive: true, mode: 0o750});
}

/** One-time data migrations, tracked by settings.schemaVersion. */
function migrate(version: number, run: () => void) {
 if (getSetting('schemaVersion', 0) >= version) return;
 db.exec('BEGIN IMMEDIATE');
 try {
  run();
  setSetting('schemaVersion', version);
  db.exec('COMMIT');
 } catch (e) {
  db.exec('ROLLBACK');
  throw e;
 }
}

// migrate(n, …) blocks for future schema changes go here; the retired ones live in deploy/legacy-upgrade.ts.

if (!getSetting('budgets')) setSetting('budgets', {companies: {}});
if (!getSetting('preferences')) setSetting('preferences', {briefTime: '20:00'});
