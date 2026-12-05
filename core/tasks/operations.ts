// A recorded write is keyed by its task and arguments. While its initial approval gate is waiting,
// the broker knows the write has not started. Once granted, a crash leaves the outcome uncertain.
import {db, hash, now} from '../store.ts';

// Only the initial synchronous invocation of the tool can register its pre-write gate. Restoring
// this immediately keeps concurrent requests and later steps of a multi-operation tool independent.
let startingOperation: string | null = null;
function startOperation(id: string, run: (operationId: string) => Promise<any>) {
 const parent = startingOperation;
 startingOperation = id;
 try { return run(id); } finally { startingOperation = parent; }
}

export async function waitForWriteApproval<T>(approve: () => Promise<T>): Promise<T> {
 const id = startingOperation;
 if (!id) return approve();
 startingOperation = null;
 db.prepare("UPDATE operations SET status='awaiting_approval' WHERE id=?").run(id);
 const decision = await approve();
 db.prepare("UPDATE operations SET status='pending' WHERE id=?").run(id);
 return decision;
}

// Called once before the broker accepts new requests. Its previous in-process waiters have gone.
export function recoverApprovalWaits() {
 db.prepare("UPDATE operations SET status='failed' WHERE status='awaiting_approval'").run();
}

// How a finished write is stored: ok → done; a validation failure → failed (safe to retry); any other failure → unknown.
function outcomeStatus(result: any) {
 if (result?.ok !== false) return 'done';
 return /\\"type\\": \\"validation\\"|"type":\s*"validation"/.test(JSON.stringify(result)) ? 'failed' : 'unknown';
}

// A write runs once per task and arguments: a done one returns its saved result, an unconfirmed one is not repeated.
/** JSON with object keys sorted at every level. */
function stableJson(v: any): string {
 if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
 if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
 return JSON.stringify(v) ?? 'null';
}
export async function recorded(w: any, b: any, run: (operationId: string) => Promise<any>) {
 // The same arguments in another key order are the same operation. (Records written before keys were sorted are
 // still found by their old id.)
 const id = hash(w.task_id + ':' + stableJson(b));
 const legacy = hash(w.task_id + ':' + JSON.stringify(b));
 let old: any = db.prepare('SELECT * FROM operations WHERE id=?').get(id)
  || (legacy !== id ? db.prepare('SELECT * FROM operations WHERE id=?').get(legacy) : null);
 if (old?.status === 'failed') {
  db.prepare('DELETE FROM operations WHERE id=?').run(old.id);
  old = null;
 }
 if (old) {
  if (old.status === 'done') return JSON.parse(old.result);
  const message = old.status === 'awaiting_approval' ? '同一操作正在等待批准，请稍后查看' : '上次同一操作的结果未确认，已阻止重复执行；请先核对远端结果';
  throw Object.assign(new Error(message), {statusCode: 409});
 }
 db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?)').run(id, w.task_id, b.tool, 'pending', null, now());
 try {
  const result = await startOperation(id, run);
  db.prepare('UPDATE operations SET status=?,result=? WHERE id=?').run(outcomeStatus(result), JSON.stringify(result), id);
  return result;
 } catch (e: any) {
  // Rejected before anything ran (bad arguments, not allowed, unknown id, still waiting for the owner): nothing happened
  // remotely, so a retry is safe. A tool says so itself with retrySafe: true (the documented name) or operationRejected
  // (true/false, which also overrides the status code: a 4xx after the remote write began is not safe).
  const rejected = e?.operationRejected ?? (e?.retrySafe === true || [400, 401, 403, 404].includes(e?.statusCode));
  db.prepare("UPDATE operations SET status=CASE WHEN status='awaiting_approval' THEN 'failed' ELSE ? END WHERE id=?")
   .run(rejected ? 'failed' : 'unknown', id);
  throw e;
 }
}
