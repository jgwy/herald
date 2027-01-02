import {t as tr} from '../i18n/server.ts';
import {db, now} from '../store.ts';
import {stopTask} from './scheduler.ts';

/** Persist the account change and retire its local work before waiting for any worker to exit. */
export async function setCliAccountStatus(userId: string, status: string, updateFields?: () => void) {
 const workers = new Set<string>();
 db.exec('BEGIN IMMEDIATE');
 try {
  const user = db.prepare('SELECT role FROM cli_users WHERE id=?').get(userId);
  if (!user || (user.role === 'owner' && status !== 'active')) throw new Error(tr("Cannot change this CLI account’s status.", "无法更改此命令行账号状态"));
  updateFields?.();
  db.prepare('UPDATE cli_users SET status=? WHERE id=?').run(status, userId);
  if (status !== 'active') {
   // A completed round may still own a worker while the harness compacts its session.
   const tokens = db.prepare(`DELETE FROM worker_tokens WHERE task_id IN (
    SELECT id FROM tasks WHERE json_extract(origin,'$.cliUser')=?
   ) RETURNING task_id`).all(userId);
   for (const row of tokens) workers.add(String(row.task_id));
   for (const row of db.prepare("SELECT id FROM tasks WHERE status='running' AND json_extract(origin,'$.cliUser')=?").all(userId)) {
    workers.add(String(row.id));
   }
   db.prepare(`UPDATE tasks SET status='cancelled',next_wake=NULL,pending_schedule=NULL,error=?,updated=?
    WHERE status IN ('queued','scheduled','running','awaiting_approval','paused','blocked')
    AND json_extract(origin,'$.cliUser')=?`).run(tr("CLI account disabled.", "命令行账号已停用"), now(), userId);
   // A completed turn can still have an unused approval awaiting a follow-up.
   db.prepare(`UPDATE op_approvals SET status='closed',decided=?,note=?
    WHERE status IN ('pending','approved') AND task_id IN
    (SELECT id FROM tasks WHERE json_extract(origin,'$.cliUser')=?)`).run(now(), tr('CLI account disabled.', '命令行账号已停用'), userId);
   if (status === 'revoked') db.prepare('DELETE FROM cli_keys WHERE user_id=?').run(userId);
  }
  db.exec('COMMIT');
 } catch (err) {
  db.exec('ROLLBACK');
  throw err;
 }
 await Promise.all([...workers].map(id => stopTask(id)));
}

/** Retire jobs created before account revocation also cancelled local work. */
export async function retireInactiveCliWork() {
 // CLI IDs are strings in origin. Unary + keeps the ID's value and drops the column affinity,
 // letting SQLite look it up in the json_extract index instead of scanning CLI history per account.
 const users = db.prepare(`SELECT u.id,u.status FROM cli_users u WHERE u.status!='active' AND EXISTS (
  SELECT 1 FROM tasks t WHERE json_extract(t.origin,'$.cliUser')=+u.id
   AND (t.status IN ('queued','scheduled','running','awaiting_approval','paused','blocked')
    OR EXISTS (SELECT 1 FROM worker_tokens w WHERE w.task_id=t.id)
    OR EXISTS (SELECT 1 FROM op_approvals a WHERE a.task_id=t.id AND a.status IN ('pending','approved')))
 )`).all();
 for (const user of users) await setCliAccountStatus(String(user.id), String(user.status));
}
