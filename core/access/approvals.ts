// Per-operation owner approval: a tool that is about to do something risky (merge a PR, commit straight to a default
// branch, change repository settings…) asks the owner first. The request goes to his private chat with a short code;
// he answers by talking to Herald ("批准 ab12" → owner_config action=op). The tool call waits for the answer for a
// while; a task that stops waiting can repeat the same call later and finds the decision recorded.
// An approval covers exactly one operation (same task, same tool, same fingerprint) and is used once. A gate that names
// its kind of operation (opts.op) may instead be covered by one of the owner's standing grants (grants.ts).
import {db, now, event} from '../store.ts';
import {useGrant} from './grants.ts';
import {waitForWriteApproval} from '../tasks/operations.ts';
import {AGENT, OWNER} from '../profile.mjs';
import {randomBytes, createHash} from 'node:crypto';

db.exec(`CREATE TABLE IF NOT EXISTS op_approvals(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,tool TEXT NOT NULL,fingerprint TEXT NOT NULL,
 summary TEXT NOT NULL,status TEXT NOT NULL,created TEXT NOT NULL,decided TEXT,note TEXT)`);
db.exec('CREATE INDEX IF NOT EXISTS op_approvals_task ON op_approvals(task_id,fingerprint)');

// All task controls, including account-wide cancellation, update tasks.status. Void the
// unused approvals in the same database statement and sweep any left by an older release.
db.exec(`CREATE TRIGGER IF NOT EXISTS void_stopped_task_approvals AFTER UPDATE OF status ON tasks
 WHEN NEW.status IN ('cancelled','paused') AND OLD.status != NEW.status BEGIN
 UPDATE op_approvals SET status='closed',decided=NEW.updated,note='任务已停止，操作批准作废'
 WHERE task_id=NEW.id AND status IN ('pending','approved');
 END`);
db.prepare(`UPDATE op_approvals SET status='closed',decided=?,note='任务已停止，操作批准作废'
 WHERE status IN ('pending','approved') AND task_id IN (SELECT id FROM tasks WHERE status IN ('cancelled','paused'))`).run(now());

// Every refusal here happens before the operation ran: retrySafe tells the write record (recorded() in
// core/tasks/operations.ts) that a later identical call may go ahead, e.g. once the owner has approved. Without it a 409
// "still waiting" was stored as an unknown outcome and the same call was refused even after the owner said yes.
const fail = (m: string, c = 403) => Object.assign(new Error(m), {statusCode: c, retrySafe: true});
let notify: (text: string, ref: string, taskId: string) => void = () => {};
/** Wired by the runtime: how an approval request reaches the owner (his private chat). */
/** Cuts a text shown for approval, saying how much was left out: what is approved is the whole operation, not the visible part. */
export const clip = (s: string, n: number) => s.length <= n ? s : `${s.slice(0, n)}…（另有 ${s.length - n} 字未显示）`;
export function onApprovalRequest(f: (text: string, ref: string, taskId: string) => void) { notify = f; }

export const fingerprint = (x: any) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 32);

/** Resolves when the owner approved this exact operation; throws when he refused or did not answer in time. */
/** anyTask: the approval is of the content itself (e.g. an extension's files by hash), so another task may use it.
 *  op: the kind of operation (e.g. 'merge'), so a standing grant `<tool>:<op>` can cover it; without it, never. */
type ApprovalOptions = {anyTask?: boolean, op?: string};
export function requireApproval(task: any, tool: string, fp: string, summary: string, waitMs = 15 * 60e3, opts: ApprovalOptions = {}) {
 return waitForWriteApproval(() => waitForDecision(task, tool, fp, summary, waitMs, opts));
}

function ensureRunning(task: any) {
 if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='running' AND attempts=?").get(task.id, task.attempts)) {
  throw fail('这轮任务已停止，不能执行待批准的操作');
 }
}

async function waitForDecision(task: any, tool: string, fp: string, summary: string, waitMs: number, opts: ApprovalOptions) {
 ensureRunning(task);
 const granted = opts.op && !opts.anyTask ? grantedApproval(task, tool, opts.op, fp, summary) : null;
 if (granted) return granted;
 let row: any = opts.anyTask
  ? db.prepare("SELECT * FROM op_approvals WHERE tool=? AND fingerprint=? AND (status IN ('pending','approved') OR (status='rejected' AND task_id=?)) ORDER BY created DESC LIMIT 1").get(tool, fp, task.id)
  : db.prepare("SELECT * FROM op_approvals WHERE task_id=? AND tool=? AND fingerprint=? AND status IN ('pending','approved','rejected') ORDER BY created DESC LIMIT 1").get(task.id, tool, fp)
   || sessionApproval(task, tool, fp);
 if (!row) {
  // One open request per task and tool: the same delete re-asked with other flags must not flood the owner with requests.
  const open: any = db.prepare("SELECT id,summary FROM op_approvals WHERE task_id=? AND tool=? AND status='pending' AND created>=? ORDER BY created DESC LIMIT 1").get(task.id, tool, new Date(Date.now() - 6 * 3600e3).toISOString());
  if (open) throw fail(`这个任务已有一项同类操作在等${OWNER}批准（${open.id}）：${String(open.summary).slice(0, 200)}。不要换参数重新发起；等他回复后再发起同一个操作（批准后会直接执行），要改方案就在答复里说明，等他决定`, 409);
  const id = randomBytes(3).toString('hex');
  db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES(?,?,?,?,?,'pending',?)").run(id, task.id, tool, fp, clip(summary, 1500), now());
  event('approval', `等待本人批准（${id}）：${summary.slice(0, 200)}`, task.space_id, task.id);
  notify(`${AGENT} 想执行一项需要你批准的操作（任务「${String(task.title || '').slice(0, 40)}」）：\n${clip(summary, 1500)}\n\n回复「批准 ${id}」或「拒绝 ${id}」。`, id, task.id);
  row = {id, status: 'pending'};
 }
 const until = Date.now() + waitMs;
 while (row?.status === 'pending' && Date.now() < until) {
  await new Promise(r => setTimeout(r, Math.min(3000, until - Date.now())));
  ensureRunning(task);
  row = db.prepare('SELECT * FROM op_approvals WHERE id=?').get(row.id);
 }
 if (row?.status === 'approved') {
  const claim = db.prepare("UPDATE op_approvals SET status='used' WHERE id=? AND status='approved'").run(row.id);
  if (claim.changes) return row.id as string;
  throw fail('这项批准已处理，请查看操作记录', 409);
 }
 if (row?.status === 'rejected') { db.prepare("UPDATE op_approvals SET status='closed' WHERE id=?").run(row.id); throw fail(`${OWNER}没有批准这项操作（${row.id}）${row.note ? '：' + row.note : ''}。别再申请同一操作；在群里或对别人不要提批准、拒绝，只说这件事暂时不做或换个做法`); }
 if (row?.status !== 'pending') throw fail('这项审批已结束，请查看操作记录', 409);
 throw fail(`已请${OWNER}批准（${row.id}），他还没回复。不要换别的方式绕过；可以先做别的，或用 schedule_wake 稍后再发起同一个操作（批准后同一操作会直接执行）`, 409);
}

/** A standing grant covers this operation: recorded as an approval row of its own (status 'granted', the grant in
 *  `note`) next to the ones he decided, so the audit of single operations stays in one table. */
function grantedApproval(task: any, tool: string, op: string, fp: string, summary: string) {
 const g = useGrant(task, `${tool}:${op}`, summary);
 if (!g) return null;
 const id = randomBytes(3).toString('hex');
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created,decided,note) VALUES(?,?,?,?,?,'granted',?,?,?)").run(id, task.id, tool, fp, summary.slice(0, 1500), now(), now(), `预先授权 ${g.id}「${g.name}」`);
 return id;
}

/** An approval granted to an earlier task of the same conversation: its asker had ended, so a later turn (the follow-up
 *  started on approval, or the owner's go-ahead) performs that same operation, so an approval is never left unrun. */
function sessionApproval(task: any, tool: string, fp: string) {
 if (!task.session_key) return null;
 return db.prepare(`SELECT a.* FROM op_approvals a JOIN tasks t ON t.id=a.task_id
  WHERE t.session_key=? AND a.tool=? AND a.fingerprint=? AND a.status='approved' ORDER BY a.created DESC LIMIT 1`).get(task.session_key, tool, fp);
}

const ENDED = ['complete', 'failed', 'blocked'];
let followUp: (row: any, task: any) => void = () => {};
/** Wired by the runtime: a follow-up turn for an approval whose asking task has already ended. */
export function onApprovedAfterEnd(f: (row: any, task: any) => void) { followUp = f; }

const APPROVAL_TTL_MS = 2 * 86400e3;
/** Anything waiting two days for his decision is void, quietly: an operation's approval (with the follow-up above,
 *  approving a stale one would still run it long after the asking task ended) and a whole request waiting to start.
 *  Owner 12-17: "很久以前的需要我批准的东西不要再让我批准了". Nothing is posted; the request just isn't done. A request he
 *  was told about is closed by desk.ts sweepRequests instead, two days after that notice, with a word to the asker. */
export function expireApprovals() {
 const before = new Date(Date.now() - APPROVAL_TTL_MS).toISOString();
 const ops = db.prepare("UPDATE op_approvals SET status='closed',decided=?,note='两天无人答复，自动作废' WHERE status IN ('pending','approved') AND created<?").run(now(), before).changes;
 const requests = db.prepare("UPDATE tasks SET status='cancelled',error='两天没等到批准，自动作废',updated=? WHERE status='awaiting_approval' AND created<? "
  + "AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.task_id=tasks.id AND o.kind='approval')").run(now(), before).changes;
 return Number(ops) + Number(requests);
}

export function pendingApprovals() {
 return (db.prepare("SELECT a.id,a.tool,a.summary,a.created,t.title,t.space_id FROM op_approvals a LEFT JOIN tasks t ON t.id=a.task_id WHERE a.status='pending' ORDER BY a.created").all() as any[]);
}

/** The owner's decision on one request (id = the short code). */
export function decideApproval(id: string, approve: boolean, note?: string) {
 const row: any = db.prepare('SELECT * FROM op_approvals WHERE id=?').get(String(id).trim().toLowerCase());
 if (!row) throw fail('没有这个待批准操作', 404);
 if (row.status !== 'pending') throw fail(`这项操作已经${row.status === 'approved' || row.status === 'used' ? '批准' : '处理'}过了`, 409);
 const decision = db.prepare(`UPDATE op_approvals SET status=?,decided=?,note=? WHERE id=? AND status='pending'
  AND EXISTS (SELECT 1 FROM tasks WHERE id=op_approvals.task_id AND status NOT IN ('cancelled','paused'))`)
  .run(approve ? 'approved' : 'rejected', now(), note ? String(note).slice(0, 300) : null, row.id);
 if (!decision.changes) throw fail('这项审批已经失效', 409);
 event('approval', `本人${approve ? '批准' : '拒绝'}了操作 ${row.id}：${row.summary.slice(0, 150)}`, null, row.task_id);
 const task: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(row.task_id);
 const ended = approve && !!task && ENDED.includes(task.status);
 if (ended) followUp(row, task);
 return {ok: true, id: row.id, status: approve ? 'approved' : 'rejected', summary: row.summary, followUp: ended};
}
