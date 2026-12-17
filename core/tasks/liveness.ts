// Is a running task still alive, and what to do with one after a control-service restart. Pure decisions (tested in
// tests/task-liveness.test.mjs) plus the in-memory count of broker calls in flight; the scheduler acts on them.
// Owner 12-17 (task system plan A): a long task must not hold a deploy, a stuck one must not hold a slot.

/** Broker calls in flight per task: a long tool call (a 40-minute build in the shell) is one call, alive throughout. */
export const inflight = new Map<string, number>();
export function callStarted(taskId: string) {
 inflight.set(taskId, (inflight.get(taskId) || 0) + 1);
}
export function callEnded(taskId: string) {
 const n = (inflight.get(taskId) || 1) - 1;
 if (n > 0) inflight.set(taskId, n);
 else inflight.delete(taskId);
}

/** No broker call (model relay, tool, checkpoint) for this long while none is in flight: the executor is stuck. */
export const STALL_MS = 15 * 60e3;
/** How long one run may hold a slot before it is saved and queued again to continue. CLI requests keep their own
 *  60-minute limit (scheduler armCliLimit). */
export const RUN_LIMIT_MS: Record<string, number> = {work: 3 * 3600e3, other: 3600e3};

export type Recovery = 'adopt-host' | 'adopt-container' | 'block' | 'requeue';
/** A task marked running when the service starts: keep its live executor (a host driver or a detached container
 *  goes on as if nothing happened), else queue it again, or block it when an outside operation's result is unknown. */
export function recoveryAction(x: {where: 'host' | 'container' | null, driverAlive: boolean, containerRunning: boolean, uncertain: boolean}): Recovery {
 if (x.where === 'host' && x.driverAlive) return 'adopt-host';
 if (x.where === 'container' && x.containerRunning) return 'adopt-container';
 return x.uncertain ? 'block' : 'requeue';
}

export type Patrol = 'stalled' | 'overtime' | null;
/** A running task's state for the patrol: stalled (silent too long), overtime (past its run limit), or fine.
 *  heartbeat/started: ISO times (null for rows from before these columns: judged from `updated` instead). */
export function patrolDecision(x: {now: number, heartbeat: string | null, started: string | null, updated: string, inflight: number, mode: string, cli: boolean}): Patrol {
 const since = (iso: string | null) => x.now - Date.parse(iso || x.updated);
 if (!x.inflight && since(x.heartbeat) > STALL_MS) return 'stalled';
 if (x.cli) return null;
 const limit = x.mode === 'work' ? RUN_LIMIT_MS.work : RUN_LIMIT_MS.other;
 // Not in the middle of a call: the run is cut between steps, so no tool call or message is lost half-way.
 if (!x.inflight && since(x.started) > limit) return 'overtime';
 return null;
}
