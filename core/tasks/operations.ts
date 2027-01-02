import {t as tr} from '../i18n/server.ts';
// A recorded write is keyed by its task and arguments. While its initial approval gate is waiting,
// the broker knows the write has not started. Once granted, a crash leaves the outcome uncertain.
import {AsyncLocalStorage} from 'node:async_hooks';
import {db, hash, now} from '../store.ts';

// Track the starting operation ID across async boundaries (await) without leaking between concurrent tool calls.
// Once the pre-write approval gate runs, the store slot is cleared so later steps of a multi-operation tool stay independent.
type OpCtx = {id: string | null};
const opStorage = new AsyncLocalStorage<OpCtx>();
function startOperation(id: string, run: (operationId: string) => Promise<any>) {
 return opStorage.run({id}, () => run(id));
}

export async function waitForWriteApproval<T>(approve: () => Promise<T>): Promise<T> {
 const ctx = opStorage.getStore();
 const id = ctx?.id;
 if (!id) return approve();
 ctx.id = null;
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
 if (typeof result.operationRejected === 'boolean') return result.operationRejected ? 'failed' : 'unknown';
 return /\\"type\\": \\"validation\\"|"type":\s*"validation"/.test(JSON.stringify(result)) ? 'failed' : 'unknown';
}

// A write runs once per task and arguments: a done one returns its saved result, an unconfirmed one is not repeated.
/** JSON with object keys sorted at every level. */
function stableJson(v: any): string {
 if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
 if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
 return JSON.stringify(v) ?? 'null';
}
export async function recorded(w: any, b: any, run: (operationId: string) => Promise<any>, operationArgs?: Record<string, unknown>) {
 // Only the idempotency key is normalized. Always retain the original tool and
 // look up receipts written with the previous sorted or insertion-order keys.
 const key = (body: string) => hash(w.task_id + ':' + body);
 if (operationArgs !== undefined && (!operationArgs || typeof operationArgs !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(operationArgs)))) {
  throw Error('Expected operationArgs to return a plain object');
 }
 // Keep normalized keys separate: an incoming raw body can itself resemble a
 // different account's derived key and must never recover that receipt.
 const id = operationArgs ? key('operation:' + stableJson({...operationArgs, tool: b.tool})) : key(stableJson(b));
 const find = db.prepare('SELECT * FROM operations WHERE id=?');
 let old = find.get(id);
 if (!old && operationArgs) old = find.get(key(stableJson(b))) || find.get(key(JSON.stringify({tool: b.tool, ...b})));
 if (!old) {
  const legacy = key(JSON.stringify(b));
  if (legacy !== id) old = find.get(legacy);
 }
 if (old?.status === 'failed') {
  db.prepare('DELETE FROM operations WHERE id=?').run(old.id);
  old = undefined;
 }
 if (old) {
  if (old.status === 'done') return JSON.parse(String(old.result));
  const message = old.status === 'awaiting_approval' ? tr("This operation is awaiting approval. Check again later.", "同一操作正在等待批准，请稍后查看") : tr("The previous result is unconfirmed. Check the external system before retrying this operation.", "上次同一操作的结果未确认，已阻止重复执行；请先核对远端结果");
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
