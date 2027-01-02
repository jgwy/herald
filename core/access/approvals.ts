// Per-operation owner approval: a tool that is about to do something risky (merge a PR, commit straight to a default
// branch, change repository settings…) asks the owner first. The request goes to his private chat with a short code;
// he answers by talking to Herald ("批准 ab12" → owner_config action=op). The tool call waits for the answer for a
// while; a task that stops waiting can repeat the same call later and finds the decision recorded.
// An approval covers exactly one operation (same task, same tool, same fingerprint) and is used once. A gate that names
// its kind of operation (opts.op) may instead be covered by one of the owner's standing grants (grants.ts).
import {t, localeForUser, withLocale} from '../i18n/server.ts';
import {db, now, event} from '../store.ts';
import {useGrant} from './grants.ts';
import {waitForWriteApproval} from '../tasks/operations.ts';
import {decisionNotice,noticeTaskTitle} from '../conversation/decision-notice.ts';
import {taskOrigin} from './authority.ts';
import type {RichMessage} from '../channel.ts';
import {OWNER} from '../profile.mjs';
import {randomBytes, createHash} from 'node:crypto';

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

// Pre-execution denials are safe to retry after authorization.
const fail = (m: string, c = 403) => Object.assign(new Error(m), {statusCode: c, retrySafe: true});
let notify: (text: string, ref: string, taskId: string, rich: RichMessage) => void = () => {};
/** Wired by the runtime: how an approval request reaches the owner (his private chat). */
/** Cuts a text shown for approval, saying how much was left out: what is approved is the whole operation, not the visible part. */
export const clip = (s: string, n: number) => s.length <= n ? s : s.slice(0,n)+t('… ({count} more characters)','…（另有 {count} 字未显示）',{count:s.length-n});
export function onApprovalRequest(f: (text: string, ref: string, taskId: string, rich: RichMessage) => void) { notify = f; }

export const fingerprint = (x: any) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 32);

/** Resolves when the owner approved this exact operation; throws when he refused or did not answer in time. */
/** anyTask: the approval is of the content itself (e.g. an extension's files by hash), so another task may use it.
 *  op: the kind of operation (e.g. 'merge'), so a standing grant `<tool>:<op>` can cover it; without it, never. */
type ApprovalOptions = {
 anyTask?: boolean;
 op?: string;
 /** Require an explicit owner decision, scoped to the request. Overrides anyTask and op. */
 direct?: boolean;
};
export function requireApproval(task: any, tool: string, fp: string, summary: string, waitMs = 15 * 60e3, opts: ApprovalOptions = {}) {
 return waitForWriteApproval(() => waitForDecision(task, tool, fp, summary, waitMs, opts));
}

function ensureRunning(task: any) {
 if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='running' AND attempts=?").get(task.id, task.attempts)) {
  throw fail(t('This attempt has stopped. The pending operation cannot run.','这轮任务已停止，不能执行待批准的操作'));
 }
}

async function waitForDecision(task: any, tool: string, fp: string, summary: string, waitMs: number, opts: ApprovalOptions) {
 ensureRunning(task);
 expireOperationApprovals();
 const direct = opts.direct ? 1 : 0;
 const granted = opts.op && !opts.anyTask && !direct ? grantedApproval(task, tool, opts.op, fp, summary) : null;
 if (granted) return granted;
 let row: any = opts.anyTask && !direct
  ? db.prepare("SELECT * FROM op_approvals WHERE direct=0 AND tool=? AND fingerprint=? AND (status IN ('pending','approved') OR (status='rejected' AND task_id=?)) ORDER BY created DESC LIMIT 1").get(tool, fp, task.id)
  : db.prepare("SELECT * FROM op_approvals WHERE task_id=? AND tool=? AND fingerprint=? AND direct=? AND status IN ('pending','approved','rejected') ORDER BY created DESC LIMIT 1").get(task.id, tool, fp, direct)
   || continuationApproval(task, tool, fp, direct);
 if (!row) {
  // Deduplicate by (task_id, tool, fingerprint) so distinct targets can request approval in parallel,
  // while still bounding simultaneous pending approvals per task+tool against runaway loops.
  const cutoff = new Date(Date.now() - 6 * 3600e3).toISOString();
  const open: any = db.prepare("SELECT id,summary FROM op_approvals WHERE task_id=? AND tool=? AND fingerprint=? AND status='pending' AND created>=? ORDER BY created DESC LIMIT 1").get(task.id, tool, fp, cutoff);
  if (open) throw fail(t('A similar operation already awaits approval from {owner} ({id}): {summary}. Wait for a decision before retrying the same operation. Do not change parameters to bypass approval.',
   '这个任务已有一项相同操作在等{owner}批准（{id}）：{summary}。不要换参数重新发起；等他回复后再发起同一个操作（批准后会直接执行），要改方案就在答复里说明，等他决定',
   {owner:OWNER,id:open.id,summary:String(open.summary).slice(0,200)}),409);
  const pendingCount: any = db.prepare("SELECT COUNT(*) n FROM op_approvals WHERE task_id=? AND tool=? AND status='pending' AND created>=?").get(task.id, tool, cutoff);
  if (Number(pendingCount?.n || 0) >= 20) throw fail(t('Too many pending {tool} approvals for this task. Wait for {owner} to decide before creating more.',
   '这个任务等待{owner}批准的 {tool} 操作过多，请先等他处理后再发起新的申请',
   {owner:OWNER,tool}),409);
  const id = randomBytes(3).toString('hex');
  db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created,direct) VALUES(?,?,?,?,?,'pending',?,?)").run(id, task.id, tool, fp, clip(summary, 1500), now(), direct);
  event('approval', t('Awaiting owner approval ({id}): {summary}','等待本人批准（{id}）：{summary}',{id,summary:summary.slice(0,200)}), task.space_id, task.id);
  const locale=localeForUser('owner');
  withLocale(locale,()=>{
   const source=db.prepare('SELECT title,origin FROM tasks WHERE id=?').get(task.id);
   const {body,rich}=decisionNotice({kind:'opapproval',taskId:task.id,ref:id,
    source:noticeTaskTitle(String(source?.title || tool),taskOrigin(source),locale),text:clip(summary,1500)});
   notify(body,id,task.id,rich);
  });
  row = {id, status: 'pending'};
 }
 const until = Date.now() + waitMs;
 while (row?.status === 'pending' && Date.now() < until) {
  await new Promise(r => setTimeout(r, Math.min(3000, until - Date.now())));
  ensureRunning(task);
  row = db.prepare('SELECT * FROM op_approvals WHERE id=?').get(row.id);
 }
 if (row?.status === 'approved') {
  const claim = db.prepare("UPDATE op_approvals SET status='used' WHERE id=? AND status='approved' AND created>?")
   .run(row.id, approvalCutoff());
  if (claim.changes) return row.id as string;
  throw fail(t('This approval has already been used. Check the activity log.','这项批准已处理，请查看操作记录'), 409);
 }
 if (row?.status === 'rejected') {
  db.prepare("UPDATE op_approvals SET status='closed' WHERE id=?").run(row.id);
  throw fail(t('{owner} declined the operation ({id}){reason}. Do not request it again or disclose this decision to others.',
   '{owner}没有批准这项操作（{id}）{reason}。别再申请同一操作；在群里或对别人不要提批准、拒绝，只说这件事暂时不做或换个做法',
   {owner:OWNER,id:row.id,reason:row.note?t(': ','：')+row.note:''}));
 }
 if (row?.status !== 'pending') throw fail(t('This approval is closed. Check the activity log.','这项审批已结束，请查看操作记录'), 409);
 throw fail(t('Waiting for {owner} to approve {id}. Do not bypass this check. Work on other steps or use schedule_wake to retry the identical operation later.',
  '已请{owner}批准（{id}），他还没回复。不要换别的方式绕过；可以先做别的，或用 schedule_wake 稍后再发起同一个操作（批准后同一操作会直接执行）',{owner:OWNER,id:row.id}),409);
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

// Group sessions can contain multiple applicants. Only the designated continuation
// may consume the original task's approval. Forks and unrelated messages cannot inherit it.
function continuationApproval(task: any, tool: string, fp: string, direct: number) {
 const ref = JSON.parse(task.origin || '{}').approvedOperation;
 if (!ref || ref.continuation !== task.id || !ref.id || !ref.task_id) return null;
 return db.prepare(`SELECT a.* FROM op_approvals a JOIN tasks t ON t.id=a.task_id
  WHERE a.id=? AND a.task_id=? AND t.space_id=? AND a.tool=? AND a.fingerprint=? AND a.direct=? AND a.status='approved'`)
  .get(ref.id, ref.task_id, task.space_id, tool, fp, direct);
}

const ENDED = ['complete', 'failed', 'blocked'];
let followUp: (row: any, task: any) => void = () => {};
/** Wired by the runtime: a follow-up turn for an approval whose asking task has already ended. */
export function onApprovedAfterEnd(f: (row: any, task: any) => void) { followUp = f; }

const APPROVAL_TTL_MS = 2 * 86400e3;
export const approvalCutoff = (ttl = APPROVAL_TTL_MS) => new Date(Date.now() - ttl).toISOString();

/** A completed run can still be continued on approval. Only a missing or stopped
 * task invalidates its pending operations before the shared deadline. */
export function expireOperationApprovals(ttl = APPROVAL_TTL_MS) {
 return Number(db.prepare(`UPDATE op_approvals SET status='expired',decided=?,note='审批超期或原任务已停止'
  WHERE status IN ('pending','approved') AND (
   created<=? OR NOT EXISTS (
    SELECT 1 FROM tasks t WHERE t.id=op_approvals.task_id AND t.status NOT IN ('cancelled','paused')
   )
  )`).run(now(), approvalCutoff(ttl)).changes);
}
/** Anything waiting two days for his decision is void, quietly: an operation's approval (with the follow-up above,
 *  approving a stale one would still run it long after the asking task ended) and a whole request waiting to start.
 *  Expiration is silent. A request he
 *  was told about is closed by desk.ts sweepRequests instead, two days after that notice, with a word to the asker. */
export function expireApprovals() {
 const before = approvalCutoff();
 const ops = expireOperationApprovals();
 const requests = db.prepare("UPDATE tasks SET status='cancelled',error='两天没等到批准，自动作废',updated=? WHERE status='awaiting_approval' AND created<? "
  + "AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.task_id=tasks.id AND o.kind='approval')").run(now(), before).changes;
 return Number(ops) + Number(requests);
}

export function pendingApprovals(includeDirect = true) {
 return (db.prepare("SELECT a.id,a.tool,a.summary,a.created,t.title,t.space_id FROM op_approvals a LEFT JOIN tasks t ON t.id=a.task_id WHERE a.status='pending' AND (a.direct=0 OR ?) ORDER BY a.created").all(Number(includeDirect)) as any[]);
}

/** The owner's decision on one request (id = the short code). */
export function decideApproval(id: string, approve: boolean, note?: string) {
 expireOperationApprovals();
 const row: any = db.prepare('SELECT * FROM op_approvals WHERE id=?').get(String(id).trim().toLowerCase());
 if (!row) throw fail(t('No such pending operation.','没有这个待批准操作'), 404);
 if (row.status !== 'pending') throw fail(['approved','used'].includes(row.status)
  ? t('This operation was already approved.','这项操作已经批准过了') : t('This operation was already handled.','这项操作已经处理过了'),409);
 const decision = db.prepare(`UPDATE op_approvals SET status=?,decided=?,note=? WHERE id=? AND status='pending'
  AND EXISTS (SELECT 1 FROM tasks WHERE id=op_approvals.task_id AND status NOT IN ('cancelled','paused'))`)
  .run(approve ? 'approved' : 'rejected', now(), note ? String(note).slice(0, 300) : null, row.id);
 if (!decision.changes) throw fail(t('This approval is no longer valid.','这项审批已经失效'), 409);
 event('approval',t('Owner {action} operation {id}: {summary}','本人{action}了操作 {id}：{summary}',
  {action:approve?t('approved','批准'):t('rejected','拒绝'),id:row.id,summary:row.summary.slice(0,150)}),null,row.task_id);
 const task: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(row.task_id);
 const ended = approve && !!task && ENDED.includes(task.status);
 if (ended) followUp(row, task);
 return {ok: true, id: row.id, status: approve ? 'approved' : 'rejected', summary: row.summary, followUp: ended};
}
