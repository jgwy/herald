import {t as tr} from '../i18n/server.ts';
// Nightly DB, archive retention plus WAL checkpoint.
import {readdir, stat, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {db, event, now, root} from '../store.ts';
import {expireOperationApprovals} from '../access/approvals.ts';

const CHECKPOINT_RETENTION_DAYS = 14;
const CHECKPOINT_TEXT_MAX = 256;
const CHECKPOINT_KEEP_PREFIX = 200;
const EVENTS_RETENTION_DAYS = 60;
const OUTBOX_RETENTION_DAYS = 90;
const ARCHIVE_RETENTION_DAYS = 30;
const BLOCKED_RETENTION_DAYS = 7;

/** Nightly data retention: compact old checkpoint bodies, drop aged events/outbox/archives, close stale blocked tasks and orphaned approvals, truncate WAL. */
export async function runRetention(opts: {
 checkpointDays?: number;
 eventsDays?: number;
 outboxDays?: number;
 archiveDays?: number;
 blockedDays?: number;
 approvalHours?: number;
} = {}) {
 const checkpointDays = opts.checkpointDays ?? CHECKPOINT_RETENTION_DAYS;
 const eventsDays = opts.eventsDays ?? EVENTS_RETENTION_DAYS;
 const outboxDays = opts.outboxDays ?? OUTBOX_RETENTION_DAYS;
 const archiveDays = opts.archiveDays ?? ARCHIVE_RETENTION_DAYS;
 const blockedDays = opts.blockedDays ?? BLOCKED_RETENTION_DAYS;

 const checkpointCutoff = new Date(Date.now() - checkpointDays * 864e5).toISOString();
 const eventsCutoff = new Date(Date.now() - eventsDays * 864e5).toISOString();
 const outboxCutoff = new Date(Date.now() - outboxDays * 864e5).toISOString();
 const archiveCutoffMs = Date.now() - archiveDays * 864e5;
 const archiveCutoffDay = new Date(archiveCutoffMs).toISOString().slice(0, 10);
 const blockedCutoff = new Date(Date.now() - blockedDays * 864e5).toISOString();
 const ts = now();

 // 0. Auto-close background (distill/implicit) and stale blocked tasks, and expire stale/orphaned pending approvals.
 const blockedInfo = db.prepare(`UPDATE tasks
  SET status = 'cancelled', updated = ?
  WHERE status = 'blocked'
    AND (mode = 'distill' OR json_extract(origin, '$.implicit') = 1 OR updated < ?)`)
  .run(ts, blockedCutoff);

 const approvalsExpired = expireOperationApprovals(opts.approvalHours === undefined ? undefined : opts.approvalHours * 3600e3);

 // 1. Truncate large checkpoint text bodies for finished/cancelled/blocked tasks older than 14 days (row metadata kept).
 const cpInfo = db.prepare(`UPDATE checkpoints
  SET text = substr(text, 1, ?) || '…[已清理]'
  WHERE length(text) > ?
    AND created < ?
    AND task_id IN (SELECT id FROM tasks WHERE status IN ('complete', 'cancelled', 'blocked') AND updated < ?)`)
  .run(CHECKPOINT_KEEP_PREFIX, CHECKPOINT_TEXT_MAX, checkpointCutoff, checkpointCutoff);

 // 2. Delete events older than 60 days.
 const evInfo = db.prepare('DELETE FROM events WHERE created < ?').run(eventsCutoff);

 // 3. Delete sent/silent/failed outbox rows older than 90 days.
 const obInfo = db.prepare("DELETE FROM outbox WHERE status IN ('sent', 'silent', 'failed') AND created < ?").run(outboxCutoff);

 // 4. Delete spaces/*/archive/*.jsonl older than 30 days.
 let archivesDeleted = 0;
 const spacesDir = join(root, 'spaces');
 for (const space of await readdir(spacesDir, {withFileTypes: true}).catch(() => [])) {
  if (!space.isDirectory()) continue;
  const archiveDir = join(spacesDir, space.name, 'archive');
  for (const name of await readdir(archiveDir).catch(() => [] as string[])) {
   if (!name.endsWith('.jsonl')) continue;
   const full = join(archiveDir, name);
   const dateMatch = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
   let expired = false;
   if (dateMatch) {
    expired = dateMatch[1] < archiveCutoffDay;
   } else {
    try { expired = (await stat(full)).mtimeMs < archiveCutoffMs; } catch {}
   }
   if (!expired) continue;
   try { await unlink(full); archivesDeleted++; } catch {}
  }
 }

 // 5. Truncate WAL file after nightly cleanup.
 try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}

 const summary = {
  blockedClosed: Number(blockedInfo.changes || 0),
  approvalsExpired,
  checkpointsTruncated: Number(cpInfo.changes || 0),
  eventsDeleted: Number(evInfo.changes || 0),
  outboxDeleted: Number(obInfo.changes || 0),
  archivesDeleted,
 };
 if (summary.blockedClosed || summary.approvalsExpired || summary.checkpointsTruncated || summary.eventsDeleted || summary.outboxDeleted || archivesDeleted) {
  event('system', tr("Overnight cleanup closed {blockedClosed} tasks, expired {approvalsExpired} approvals, shortened {checkpointsTruncated} checkpoints and removed {eventsDeleted} events, {outboxDeleted} outgoing messages and {archivesDeleted} archives.", "夜间数据保留清理完成：关闭后台/超期卡住任务 {blockedClosed} 条、过期审批 {approvalsExpired} 条、截断检查点 {checkpointsTruncated} 条，删除事件 {eventsDeleted} 条、出站记录 {outboxDeleted} 条、归档 {archivesDeleted} 份", {blockedClosed: summary.blockedClosed, approvalsExpired: summary.approvalsExpired, checkpointsTruncated: summary.checkpointsTruncated, eventsDeleted: summary.eventsDeleted, outboxDeleted: summary.outboxDeleted, archivesDeleted}));
 }
 return summary;
}
