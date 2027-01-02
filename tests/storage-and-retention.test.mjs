// Core schema and migration, user metadata, blocked alert deduplication,
// AsyncLocalStorage in operations.ts, async backup scrypt & HERALD01/HERALD01 headers,
// and nightly retention in upkeep.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createCipheriv, randomBytes, randomUUID, scryptSync} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-storage-'));
const keyFile = join(dir, 'master.key');
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = keyFile;
writeFileSync(keyFile, randomBytes(32));

const {db, now, migrateOwnerUser, getUserMeta, setUserMeta, shouldThrottleBlockedAlert, instanceShmDir} = await import('../core/store.ts');
const {recorded, waitForWriteApproval} = await import('../core/tasks/operations.ts');
const {BACKUP_MAGICS, decryptBackupBuffer, isSupportedBackupHeader} = await import('../core/api/backup.ts');
const {runRetention} = await import('../core/tasks/maintenance.ts');

test.after(() => {
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('SQLite PRAGMAs, new tables, sessions.user_id, and unified indexes exist', () => {
 const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
 for (const t of ['plugin_migrations', 'users', 'user_identities', 'space_members', 'web_threads', 'op_approvals']) {
  assert.ok(tables.has(t), `missing table ${t}`);
 }
 const sessCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
 assert.ok(sessCols.has('user_id'));

 const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
 for (const idx of [
  'usage_task_provider_created',
  'usage_provider_month_currency_space',
  'usage_created',
  'chat_messages_calls',
  'chat_messages_space_created',
  'documents_kind_space_updated',
  'op_approvals_status_created',
  'tasks_distill',
  'web_threads_space_user',
 ]) {
  assert.ok(indexes.has(idx), `missing index ${idx}`);
 }
 assert.equal(instanceShmDir('lark'), '/dev/shm/herald-lark');
});

test('admin -> users migration is idempotent and getUserMeta/setUserMeta merge per namespace', () => {
 db.prepare("INSERT OR REPLACE INTO admin(id, username, password, totp, last_counter, recovery) VALUES(1, 'boss', 'hash1', 'totp1', 7, '[\"r1\"]')")
  .run();
 assert.equal(migrateOwnerUser(), true);
 assert.equal(migrateOwnerUser(), false);

 const owner = db.prepare("SELECT * FROM users WHERE id='owner'").get();
 assert.equal(owner.username, 'boss');
 assert.equal(owner.password_hash, 'hash1');
 assert.equal(owner.totp_secret, 'totp1');
 assert.equal(owner.last_counter, 7);
 assert.equal(owner.recovery, '["r1"]');
 assert.equal(owner.role, 'owner');
 assert.equal(owner.status, 'active');

 assert.deepEqual(getUserMeta('owner', 'ui'), {});
 assert.deepEqual(setUserMeta('owner', 'ui', {theme: 'dark', pageSize: 20}), {theme: 'dark', pageSize: 20});
 assert.deepEqual(setUserMeta('owner', 'ui', {theme: 'light'}), {theme: 'light', pageSize: 20});
 assert.deepEqual(setUserMeta('owner', 'notify', {email: false}), {email: false});
 assert.deepEqual(getUserMeta('owner', 'ui'), {theme: 'light', pageSize: 20});
 assert.deepEqual(getUserMeta('owner', 'notify'), {email: false});
 assert.deepEqual(getUserMeta('missing-user', 'ui'), {});
});

test('blocked alert throttling suppresses identical repeats within window', () => {
 assert.equal(shouldThrottleBlockedAlert('private', 'executor outage', 60_000), false);
 assert.equal(shouldThrottleBlockedAlert('private', 'executor outage', 60_000), true);
 assert.equal(shouldThrottleBlockedAlert('private', 'different error', 60_000), false);
 assert.equal(shouldThrottleBlockedAlert('co-a', 'executor outage', 60_000), false);
});

test('operations.ts AsyncLocalStorage preserves operationId across await with concurrent ops', async () => {
 const mkTask = () => {
  const id = randomUUID(), ts = now();
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'private','t','p','running','work','{}',?,?)")
   .run(id, ts, ts);
  return {task_id: id, space_id: 'private'};
 };
 const w1 = mkTask(), w2 = mkTask();
 const statusesSeen = {};
 const runOp = (label, delayMs) => async opId => {
  await new Promise(r => setTimeout(r, delayMs));
  await waitForWriteApproval(async () => {
   const row = db.prepare('SELECT status FROM operations WHERE id=?').get(opId);
   statusesSeen[label] = row.status;
   await new Promise(r => setTimeout(r, 15));
   return true;
  });
  return {ok: true, label};
 };
 const [r1, r2] = await Promise.all([
  recorded(w1, {tool: 't', k: 1}, runOp('op1', 20)),
  recorded(w2, {tool: 't', k: 2}, runOp('op2', 5)),
 ]);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(statusesSeen.op1, 'awaiting_approval');
 assert.equal(statusesSeen.op2, 'awaiting_approval');
});

test('backup.ts accepts both HERALD01 and HERALD01 headers via async scrypt', async () => {
 assert.deepEqual([...BACKUP_MAGICS], ['HERALD01', 'HERALD01']);
 const passphrase = 'strong-test-passphrase-123';
 const plain = Buffer.from('synthetic backup archive payload');
 for (const magic of BACKUP_MAGICS) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv);
  const enc = Buffer.concat([Buffer.from(magic), salt, iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  assert.equal(isSupportedBackupHeader(enc), true);
  assert.deepEqual(await decryptBackupBuffer(enc, passphrase), plain);
 }
 assert.equal(isSupportedBackupHeader(Buffer.from('NOPE0001')), false);
 await assert.rejects(decryptBackupBuffer(Buffer.alloc(64, 0), passphrase), /备份格式错误/);
});

test('runRetention truncates old checkpoints and deletes aged events/outbox/archive files while keeping recent', async () => {
 const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString();
 const oldTask = randomUUID(), recentTask = randomUUID();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'private','old','p','complete','work','{}',?,?)")
  .run(oldTask, daysAgo(30), daysAgo(20));
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'private','new','p','complete','work','{}',?,?)")
  .run(recentTask, daysAgo(2), daysAgo(1));

 const bigBody = 'A'.repeat(2000);
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,?,?,?,?)")
  .run(oldTask, 'claude-code', 'tool/result', bigBody, daysAgo(20));
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,?,?,?,?)")
  .run(recentTask, 'claude-code', 'tool/result', bigBody, daysAgo(1));

 db.prepare("INSERT INTO events(space_id,task_id,kind,message,created) VALUES('private',NULL,'system','old-event',?)").run(daysAgo(65));
 db.prepare("INSERT INTO events(space_id,task_id,kind,message,created) VALUES('private',NULL,'system','new-event',?)").run(daysAgo(10));

 db.prepare("INSERT INTO outbox(id,task_id,origin,body,status,created) VALUES('ob-old-sent',NULL,'{}','x','sent',?)").run(daysAgo(95));
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,status,created) VALUES('ob-old-failed',NULL,'{}','x','failed',?)").run(daysAgo(95));
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,status,created) VALUES('ob-old-pending',NULL,'{}','x','pending',?)").run(daysAgo(95));
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,status,created) VALUES('ob-new-sent',NULL,'{}','x','sent',?)").run(daysAgo(10));

 const archDir = join(dir, 'spaces', 'private', 'archive');
 mkdirSync(archDir, {recursive: true});
 const oldArch = join(archDir, `${daysAgo(40).slice(0, 10)}.jsonl`);
 const newArch = join(archDir, `${daysAgo(5).slice(0, 10)}.jsonl`);
 writeFileSync(oldArch, '{}\n');
 writeFileSync(newArch, '{}\n');

 const summary = await runRetention();
 assert.equal(summary.checkpointsTruncated, 1);
 assert.equal(summary.eventsDeleted, 1);
 assert.equal(summary.outboxDeleted, 2);
 assert.equal(summary.archivesDeleted, 1);

 const oldCp = db.prepare('SELECT text,kind FROM checkpoints WHERE task_id=?').get(oldTask);
 assert.equal(oldCp.kind, 'tool/result');
 assert.ok(oldCp.text.length < 300 && oldCp.text.endsWith('…[已清理]'));
 assert.equal(db.prepare('SELECT text FROM checkpoints WHERE task_id=?').get(recentTask).text, bigBody);

 assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE message='old-event'").get().n, 0);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE message='new-event'").get().n, 1);

 assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE id='ob-old-sent'").get().n, 0);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE id='ob-old-failed'").get().n, 0);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE id='ob-old-pending'").get().n, 1);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE id='ob-new-sent'").get().n, 1);

 assert.equal(existsSync(oldArch), false);
 assert.equal(existsSync(newArch), true);
});
