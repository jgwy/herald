// Schema creation, additive columns, indexes, seed spaces, and idempotent admin -> users owner migration.
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {OWNER} from '../profile.mjs';
import {db, root} from './connection.ts';
import {now} from './crypto.ts';
import {getSetting, setSetting} from './settings.ts';
import {installTaskFacts} from './task-facts.ts';

// Keep the partial index and dashboard query on the same visibility predicate.
export const MAIN_WHERE = `
 mode != 'distill'
 AND COALESCE(json_extract(origin, '$.background'), 0) = 0
 AND COALESCE(json_extract(origin, '$.hideFromMainChat'), 0) = 0
 AND COALESCE(json_extract(origin, '$.superseded'), 0) = 0
 AND json_extract(origin, '$.internal') IS NULL
 AND (
  json_extract(origin, '$.webThread') = 'main'
  OR (
   json_extract(origin, '$.webThread') IS NULL
   AND COALESCE(json_extract(origin, '$.isOwner'), 0) = 1
   AND (
    COALESCE(json_extract(origin, '$.isPrivate'), 0) = 1
    OR COALESCE(json_extract(origin, '$.ownerDM'), 0) = 1
    OR COALESCE(json_extract(origin, '$.privateOnly'), 0) = 1
   )
  )
 )
`;

// Bound page retention independently from the heap on dense hosts.
const compact = process.env.HERALD_LOW_MEMORY==='1';
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA synchronous=${db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_term'").get()?'FULL':'NORMAL'};
PRAGMA cache_size=${compact?-8192:-65536};
PRAGMA temp_store=MEMORY;
PRAGMA mmap_size=${compact?0:268435456};
PRAGMA wal_autocheckpoint=1000;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=15000;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin(id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, password TEXT NOT NULL,
 totp TEXT NOT NULL, last_counter INTEGER NOT NULL DEFAULT -1, recovery TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS credentials(space_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, updated TEXT NOT NULL,
 PRIMARY KEY(space_id, kind));
CREATE TABLE IF NOT EXISTS connection_bindings(id TEXT PRIMARY KEY, policy TEXT NOT NULL, expires INTEGER NOT NULL);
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
CREATE TABLE IF NOT EXISTS private_task_authorizations(
 task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, state_hash TEXT NOT NULL UNIQUE,
 provider TEXT NOT NULL, user_id TEXT NOT NULL, attempt INTEGER NOT NULL, expires INTEGER NOT NULL);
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
CREATE TABLE IF NOT EXISTS op_approvals(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, tool TEXT NOT NULL, fingerprint TEXT NOT NULL,
 summary TEXT NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL, decided TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS decision_receipts(
 actor_id TEXT NOT NULL, request_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, target_id TEXT NOT NULL, action TEXT NOT NULL, input_hash TEXT NOT NULL, decided TEXT NOT NULL,
 PRIMARY KEY(actor_id,request_id));
CREATE TABLE IF NOT EXISTS plugin_migrations(plugin TEXT NOT NULL, version INTEGER NOT NULL, name TEXT, applied_at TEXT NOT NULL,
 PRIMARY KEY(plugin, version));
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE, display_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
 status TEXT NOT NULL DEFAULT 'active', password_hash TEXT, totp_secret TEXT, last_counter INTEGER NOT NULL DEFAULT -1,
 recovery TEXT NOT NULL DEFAULT '[]', meta TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS user_identities(provider TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT '', external_id TEXT NOT NULL,
 user_id TEXT NOT NULL, profile_json TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL, PRIMARY KEY(provider, tenant, external_id));
CREATE TABLE IF NOT EXISTS team_invitations(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, issuer TEXT NOT NULL,
 provider TEXT NOT NULL, tenant TEXT NOT NULL, subject TEXT, display_name TEXT NOT NULL, role TEXT NOT NULL,
 spaces TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS space_members(space_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
 created TEXT NOT NULL, PRIMARY KEY(space_id, user_id));
CREATE TABLE IF NOT EXISTS web_threads(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
 session_key TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
`);

/** Adds the listed columns to a table when they are missing (SQLite has no ADD COLUMN IF NOT EXISTS). */
function addColumns(table: string, columns: [string, string][]) {
 const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map(c => c.name));
 for (const [column, ddl] of columns) {
  if (!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
 }
}

addColumns('op_approvals', [['direct', 'INTEGER NOT NULL DEFAULT 0']]);

addColumns('web_threads', [
 ['title_kind', 'TEXT'],
 ['reply_locale', "TEXT CHECK(reply_locale IN ('en','zh-CN','zh-HK','zh-TW'))"],
 ['shared', 'INTEGER NOT NULL DEFAULT 0'],
 ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
]);

/** Rebuilds web_threads when an older database still restricts reply_locale to en / zh-CN. */
export function migrateWebThreadsReplyLocale(): boolean {
 const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='web_threads'").get() as {sql?: string} | undefined;
 const ddl = String(row?.sql || '');
 if (!ddl || !ddl.includes('reply_locale') || (ddl.includes("'zh-HK'") && ddl.includes("'zh-TW'"))) return false;
 db.exec('BEGIN IMMEDIATE');
 try {
  db.exec(`CREATE TABLE web_threads_next(
   id TEXT PRIMARY KEY, space_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
   session_key TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL,
   title_kind TEXT,
   reply_locale TEXT CHECK(reply_locale IN ('en','zh-CN','zh-HK','zh-TW')),
   shared INTEGER NOT NULL DEFAULT 0,
   pinned INTEGER NOT NULL DEFAULT 0
  )`);
  db.exec(`INSERT INTO web_threads_next(id, space_id, user_id, title, session_key, created, updated, title_kind, reply_locale, shared, pinned)
   SELECT id, space_id, user_id, title, session_key, created, updated, title_kind, reply_locale, shared, pinned FROM web_threads`);
  db.exec('DROP TABLE web_threads');
  db.exec('ALTER TABLE web_threads_next RENAME TO web_threads');
  db.exec('CREATE INDEX IF NOT EXISTS web_threads_space_user ON web_threads(space_id, user_id, updated DESC)');
  db.exec('COMMIT');
  return true;
 } catch (err) {
  db.exec('ROLLBACK');
  throw err;
 }
}

migrateWebThreadsReplyLocale();

addColumns('tasks', [
 ['executor', "TEXT NOT NULL DEFAULT 'claude-code'"],
 ['execution_profile', 'TEXT'],
 ['execution_provider', 'TEXT'],
 ['execution_role', 'TEXT'],
 ['execution_binding', 'TEXT'],
 ['execution_tried', 'TEXT'],
 ['taint', "TEXT NOT NULL DEFAULT '[]'"],
 ['session_key', 'TEXT'],
 ['pending_schedule', 'TEXT'],
 ['usage', 'TEXT'],
 ['heartbeat_at', 'TEXT'],
 ['run_started', 'TEXT'],
 ['driver_pid', 'INTEGER'],
 ['cli_deadline', 'INTEGER'],
]);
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
 ['card_scope', 'TEXT'],
 ['superseded_by', 'TEXT'],
 ['card_closed', 'TEXT'],
 ['not_before', 'TEXT'],
 ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
 ['retry_at', 'TEXT'],
]);
addColumns('spaces', [
 ['platform', 'TEXT'],
 ['position', 'INTEGER'],
]);
addColumns('sessions', [
 ['user_id', "TEXT NOT NULL DEFAULT 'owner'"],
 ['auth_provider', 'TEXT'],
 ['auth_tenant', 'TEXT'],
 ['auth_subject', 'TEXT'],
]);
addColumns('documents', [
 ['path', 'TEXT'],
 ['summary', "TEXT NOT NULL DEFAULT ''"],
 ['tags', "TEXT NOT NULL DEFAULT ''"],
 ['hash', 'TEXT'],
 ['kind', "TEXT NOT NULL DEFAULT 'page'"],
]);

db.exec(`
CREATE TRIGGER IF NOT EXISTS revoke_bound_sessions AFTER DELETE ON user_identities
BEGIN
 DELETE FROM sessions WHERE user_id=OLD.user_id AND auth_provider=OLD.provider
  AND auth_tenant=OLD.tenant AND auth_subject=OLD.external_id;
END;
CREATE TRIGGER IF NOT EXISTS invalidate_task_authorization
 AFTER UPDATE OF status,attempts,space_id,origin,approved,mode,session_key,prompt,error ON tasks
 WHEN OLD.status='blocked'
BEGIN
 DELETE FROM private_task_authorizations WHERE task_id=OLD.id;
END;
CREATE INDEX IF NOT EXISTS active_chat_destinations ON chats(chat_id,space_id,app_id) WHERE kind='group' AND member=1;
CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(app_id, chat_id, created);
CREATE INDEX IF NOT EXISTS chat_messages_calls ON chat_messages(created DESC) WHERE addressed=1 OR for_owner=1 OR implicit=1;
CREATE INDEX IF NOT EXISTS chat_messages_space_created ON chat_messages(space_id, created DESC);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_hook_request ON tasks(json_extract(origin,'$.hookRequestKey'))
 WHERE json_extract(origin,'$.hookRequestKey') IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS tasks_connection_request ON tasks(json_extract(origin,'$.connectionRequest'))
 WHERE json_extract(origin,'$.connectionGrantId') IS NOT NULL AND json_extract(origin,'$.connectionRequest') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_binding ON tasks(json_extract(origin,'$.connectionGrantId'))
 WHERE json_extract(origin,'$.connectionGrantId') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_created ON tasks(created);
CREATE INDEX IF NOT EXISTS tasks_space_created_id ON tasks(space_id,created DESC,id DESC);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_status_space ON tasks(status, space_id);
CREATE INDEX IF NOT EXISTS tasks_queued_created ON tasks(created) WHERE status='queued';
CREATE INDEX IF NOT EXISTS tasks_scheduled_wake ON tasks(status, next_wake) WHERE status='scheduled';
CREATE INDEX IF NOT EXISTS tasks_origin_chat ON tasks(json_extract(origin,'$.chatId'), updated);
CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated);
CREATE INDEX IF NOT EXISTS tasks_distill ON tasks(mode, status) WHERE mode='distill';
CREATE INDEX IF NOT EXISTS tasks_cli_created ON tasks(json_extract(origin,'$.cliUser'),created)
 WHERE json_extract(origin,'$.cliUser') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_cli_active ON tasks(json_extract(origin,'$.cliUser'))
 WHERE status IN ('queued','running') AND json_extract(origin,'$.cli')=1;
CREATE INDEX IF NOT EXISTS worker_tokens_task ON worker_tokens(task_id);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_task_created ON events(task_id, created) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_test_session ON tasks(session_key) WHERE json_extract(origin,'$.test')=1;
CREATE INDEX IF NOT EXISTS checkpoints_task ON checkpoints(task_id, id);
CREATE INDEX IF NOT EXISTS outbox_live_card ON outbox(card_scope) WHERE card_scope IS NOT NULL AND status IN ('pending','sent') AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS outbox_task ON outbox(task_id, created);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS outbox_status_created ON outbox(status, created);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(max(coalesce(not_before,''),coalesce(retry_at,''))) WHERE status='pending';
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
CREATE INDEX IF NOT EXISTS space_members_user_space ON space_members(user_id,space_id,role);
CREATE INDEX IF NOT EXISTS outbox_origin_chat ON outbox(json_extract(origin,'$.chatId'), created) WHERE status='sent';
CREATE INDEX IF NOT EXISTS operations_task ON operations(task_id, created);
CREATE INDEX IF NOT EXISTS decision_receipts_task ON decision_receipts(task_id);
CREATE INDEX IF NOT EXISTS questions_pending ON questions(created,id) WHERE answer IS NULL;
CREATE INDEX IF NOT EXISTS questions_task ON questions(task_id);
CREATE INDEX IF NOT EXISTS usage_task_provider_created ON usage(task_id, provider, created);
CREATE INDEX IF NOT EXISTS usage_provider_month_currency_space ON usage(provider, month, currency, space_id);
CREATE INDEX IF NOT EXISTS usage_created ON usage(created);

CREATE INDEX IF NOT EXISTS op_approvals_status_created ON op_approvals(status, created);
CREATE INDEX IF NOT EXISTS tasks_owner_replies ON tasks(id) WHERE json_extract(origin,'$.answeredByOwner')=1;
CREATE INDEX IF NOT EXISTS tasks_web_main ON tasks(created) WHERE ${MAIN_WHERE};
CREATE INDEX IF NOT EXISTS tasks_web_thread ON tasks(json_extract(origin,'$.webThread'), space_id, created DESC)
 WHERE json_extract(origin,'$.webThread') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_web_active ON tasks(json_extract(origin,'$.webThread'), space_id, status)
 WHERE status IN ('queued','running','awaiting_approval','blocked') AND json_extract(origin,'$.webThread') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_member_dm ON tasks(space_id, json_extract(origin,'$.teamUserId'))
 WHERE json_extract(origin,'$.teamAdmission') IS NOT NULL AND json_extract(origin,'$.isPrivate')=1;
CREATE INDEX IF NOT EXISTS tasks_web_images ON tasks(space_id) WHERE json_extract(origin,'$.webImages') IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_web_user ON tasks(space_id, json_extract(origin,'$.userId'), updated DESC)
 WHERE json_extract(origin,'$.platform')='web';
CREATE INDEX IF NOT EXISTS web_threads_space_user ON web_threads(space_id, user_id, updated DESC);
`);

// A deterministic tie breaker also lets SQLite stop early on large imported pages.
const orderIndex = db.prepare("SELECT name FROM pragma_index_info('documents_kind_space_updated')").all();
if (orderIndex.length && !orderIndex.some(row=>row.name==='id')) {
 db.exec('DROP INDEX documents_kind_space_updated');
}
db.exec('CREATE INDEX IF NOT EXISTS documents_kind_space_updated ON documents(kind,space_id,updated DESC,id DESC)');
installTaskFacts();

// Seed built-in spaces (idempotent on every boot).
for (const [id, name, kind, position] of [['private', '个人全局记忆', 'private', 1], ['shared', '共同知识', 'shared', 2]] as const) {
 db.prepare('INSERT OR IGNORE INTO spaces(id,name,kind,created,platform,position) VALUES(?,?,?,?,NULL,?)').run(id, name, kind, now(), position);
 mkdirSync(join(root, 'spaces', id, 'workspace'), {recursive: true, mode: 0o750});
}

/** Idempotently copies the legacy admin row (id=1) into users (id='owner'). */
export function migrateOwnerUser(): boolean {
 const adminRow: any = db.prepare('SELECT username, password, totp, last_counter, recovery FROM admin WHERE id=1').get();
 if (!adminRow) return false;
 if (db.prepare("SELECT 1 FROM users WHERE id='owner'").get()) return false;
 const ts = now();
 const info = db.prepare(`INSERT OR IGNORE INTO users(id, username, display_name, role, status, password_hash, totp_secret, last_counter, recovery, meta, created, updated)
  VALUES('owner', ?, ?, 'owner', 'active', ?, ?, ?, ?, '{}', ?, ?)`).run(
  adminRow.username, OWNER || adminRow.username, adminRow.password, adminRow.totp,
  Number(adminRow.last_counter ?? -1), adminRow.recovery || '[]', ts, ts,
 );
 return Number(info.changes) > 0;
}

migrateOwnerUser();

if (!getSetting('budgets')) setSetting('budgets', {companies: {}});
if (!getSetting('preferences')) setSetting('preferences', {briefTime: '20:00'});
