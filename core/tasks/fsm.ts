// Explicit task finite state machine: canonical statuses, allowed transition graph,
// and atomic SQLite compare-and-swap transitions with allowlisted column updates.
import {db, now, publishTaskState} from '../store.ts';
import {nudgeWakeTimer} from './longwake.ts';

export const TASK_STATUSES = [
 'awaiting_approval',
 'queued',
 'running',
 'scheduled',
 'blocked',
 'paused',
 'complete',
 'cancelled',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
 awaiting_approval: ['queued', 'cancelled'],
 queued: ['running', 'scheduled', 'paused', 'cancelled', 'blocked'],
 running: ['complete', 'blocked', 'scheduled', 'queued', 'paused', 'cancelled'],
 scheduled: ['queued', 'running', 'scheduled', 'paused', 'cancelled', 'blocked'],
 blocked: ['queued', 'running', 'scheduled', 'paused', 'cancelled', 'complete'],
 paused: ['queued', 'cancelled'],
 complete: [],
 cancelled: [],
};

const STATUS_SET = new Set<string>(TASK_STATUSES);

const SAFE_JSON_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface TaskUpdateColumns {
 next_wake: string | null;
 pending_schedule: string | null;
 result: string;
 error: string;
 prompt: string;
 title: string;
 attempts: number;
 container: string | null;
 executor: string;
 execution_profile: string | null;
 execution_provider: string | null;
 execution_role: string | null;
 execution_binding: string | null;
 execution_tried: string | null;
 cli_deadline: number | null;
 run_started: string | null;
 heartbeat_at: string | null;
 approved: string | null;
 session_id: string | null;
 session_key: string | null;
 driver_pid: number | null;
 usage: string | null;
 origin: string;
}

const ALLOWLISTED_COLUMNS = new Set<keyof TaskUpdateColumns>([
 'next_wake',
 'pending_schedule',
 'result',
 'error',
 'prompt',
 'title',
 'attempts',
 'container',
 'executor',
 'execution_profile',
 'execution_provider',
 'execution_role',
 'execution_binding',
 'execution_tried',
 'cli_deadline',
 'run_started',
 'heartbeat_at',
 'approved',
 'session_id',
 'session_key',
 'driver_pid',
 'usage',
 'origin',
]);

export type OriginJsonValue = string | number | boolean | null;

export interface TransitionOptions {
 /** Optional precondition: current DB status must match one of these statuses. */
 from?: TaskStatus | readonly TaskStatus[];
 /** Optional optimistic-concurrency check on tasks.attempts. */
 expectedAttempts?: number;
 /** Optional extra columns to update atomically alongside status and updated. */
 set?: Partial<TaskUpdateColumns>;
 /** Optional JSON keys to set in tasks.origin via SQLite json_set(). */
 originSet?: Record<string, OriginJsonValue>;
 /** Optional JSON keys to remove from tasks.origin via SQLite json_remove(). */
 originRemove?: readonly string[];
 /** Override updated timestamp (defaults to now()). */
 updated?: string;
 /** Publish task state via publishTaskState() after a successful change (defaults to true). */
 publish?: boolean;
 /** Throw an Error instead of returning {ok: false, reason: 'disallowed'} on an illegal FSM edge. */
 throwOnInvalid?: boolean;
}

export type TransitionFailureReason = 'not_found' | 'invalid_status' | 'disallowed' | 'cas_conflict';

export type TransitionResult =
 | {ok: true; from: TaskStatus; to: TaskStatus; updated: string}
 | {ok: false; reason: TransitionFailureReason; from: TaskStatus | string | null; to: TaskStatus};

export function isTaskStatus(value: unknown): value is TaskStatus {
 return typeof value === 'string' && STATUS_SET.has(value);
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
 const allowed = ALLOWED_TRANSITIONS[from];
 return Array.isArray(allowed) && allowed.includes(to);
}

function buildOriginExpression(
 originRemove: readonly string[] | undefined,
 originSet: Record<string, OriginJsonValue> | undefined,
 params: unknown[],
): string | null {
 const removeKeys = originRemove?.length ? originRemove : [];
 const setEntries = originSet ? Object.entries(originSet).filter(([, v]) => v !== undefined) : [];
 if (!removeKeys.length && !setEntries.length) return null;

 let expr = 'origin';
 if (removeKeys.length) {
  const paths: string[] = [];
  for (const key of removeKeys) {
   if (!SAFE_JSON_KEY.test(key)) throw new Error(`Invalid origin key in originRemove: ${key}`);
   paths.push(`'$.${key}'`);
  }
  expr = `json_remove(${expr},${paths.join(',')})`;
 }
 if (setEntries.length) {
  const args: string[] = [];
  for (const [key, val] of setEntries) {
   if (!SAFE_JSON_KEY.test(key)) throw new Error(`Invalid origin key in originSet: ${key}`);
   if (typeof val === 'boolean') {
    args.push(`'$.${key}',json('${val ? 'true' : 'false'}')`);
   } else {
    args.push(`'$.${key}',?`);
    params.push(val);
   }
  }
  expr = `json_set(${expr},${args.join(',')})`;
 }
 return expr;
}

/**
 * Atomically transitions a task to `toStatus` after verifying the edge against ALLOWED_TRANSITIONS.
 * Executes a SQLite CAS `UPDATE tasks SET status=?, updated=? [, ...] WHERE id=? AND status=? AND attempts=?`.
 */
export function transitionTask(
 taskId: string,
 toStatus: TaskStatus,
 opts: TransitionOptions = {},
): TransitionResult {
 if (!isTaskStatus(toStatus)) {
  throw new Error(`Invalid target task status: ${String(toStatus)}`);
 }

 const row = db.prepare('SELECT status, attempts FROM tasks WHERE id=?').get(taskId) as
  | {status: string; attempts: number}
  | undefined;
 if (!row) return {ok: false, reason: 'not_found', from: null, to: toStatus};
 if (!isTaskStatus(row.status)) {
  return {ok: false, reason: 'invalid_status', from: row.status, to: toStatus};
 }
 const current: TaskStatus = row.status;

 if (opts.from !== undefined) {
  const allowedFrom = Array.isArray(opts.from) ? opts.from : [opts.from];
  if (!allowedFrom.includes(current)) {
   return {ok: false, reason: 'cas_conflict', from: current, to: toStatus};
  }
 }

 if (!canTransition(current, toStatus)) {
  if (opts.throwOnInvalid) {
   throw new Error(`Disallowed task transition: ${current} -> ${toStatus} (task ${taskId})`);
  }
  return {ok: false, reason: 'disallowed', from: current, to: toStatus};
 }

 if (opts.expectedAttempts !== undefined && Number(row.attempts) !== opts.expectedAttempts) {
  return {ok: false, reason: 'cas_conflict', from: current, to: toStatus};
 }

 const ts = opts.updated ?? now();
 const assignments: string[] = ['status=?', 'updated=?'];
 const params: unknown[] = [toStatus, ts];

 if (opts.set) {
  for (const [col, val] of Object.entries(opts.set)) {
   if (val === undefined) continue;
   if (!ALLOWLISTED_COLUMNS.has(col as keyof TaskUpdateColumns)) {
    throw new Error(`Disallowed task update column: ${col}`);
   }
   assignments.push(`${col}=?`);
   params.push(val);
  }
 }

 const hasOriginOps = Boolean(opts.originRemove?.length || (opts.originSet && Object.keys(opts.originSet).length));
 if (hasOriginOps) {
  if (opts.set?.origin !== undefined) {
   throw new Error('Cannot combine set.origin with originSet/originRemove');
  }
  const originExpr = buildOriginExpression(opts.originRemove, opts.originSet, params);
  if (originExpr) assignments.push(`origin=${originExpr}`);
 }

 // A cancelled or paused run must not carry a pending schedule into a later resume.
 if ((current==='scheduled'&&toStatus!=='scheduled'||toStatus==='cancelled'||toStatus==='paused')&&opts.set?.next_wake===undefined)
  assignments.push('next_wake=NULL');
 if ((toStatus==='cancelled'||toStatus==='paused')&&opts.set?.pending_schedule===undefined)
  assignments.push('pending_schedule=NULL');
 params.push(taskId, current, row.attempts);
 const sql = `UPDATE tasks SET ${assignments.join(',')} WHERE id=? AND status=? AND attempts=?`;
 const result = db.prepare(sql).run(...(params as any[]));
 if (!result.changes) {
  return {ok: false, reason: 'cas_conflict', from: current, to: toStatus};
 }

 // Timer maintenance belongs to the transition, regardless of which surface
 // requested it or whether its caller publishes a more specific event.
 if (current==='scheduled'||toStatus==='scheduled')nudgeWakeTimer();
 if (opts.publish !== false) {
  publishTaskState(taskId, 'task', ts);
 }

 return {ok: true, from: current, to: toStatus, updated: ts};
}

// UI and chat use the same control rules. Approval still requires the
// dedicated decision path, which checks grants and binds the approver.
export const CONTROL_FROM: Record<string,TaskStatus[]> = {
 approve:['awaiting_approval','paused','blocked'], reject:['awaiting_approval'],
 pause:['queued','scheduled','running','blocked'],
 cancel:['queued','scheduled','running','blocked','awaiting_approval','paused'],
 resume:['blocked','paused'],
};
export function controlTask(task:{id:string;attempts:number;approved?:string|null}, op:'pause'|'cancel'|'resume'){
 if(op==='resume'&&!task.approved)return false;
 return transitionTask(task.id,op==='pause'?'paused':op==='cancel'?'cancelled':'queued',{
  from:CONTROL_FROM[op],expectedAttempts:task.attempts,publish:false,
  set:op==='resume'?{error:'',next_wake:null,pending_schedule:null}:undefined,
 }).ok;
}
