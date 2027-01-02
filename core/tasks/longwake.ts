// In-process precision wake scheduler backed by SQLite MIN(next_wake).
// Replaces the legacy external Cryochamber daemon with a single unref'd setTimeout
// clamped safely to Node's 32-bit timer ceiling (2,147,483,647 ms ≈ 24.85 days).
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {db, root} from '../store.ts';

/** Maximum safe delay for Node.js setTimeout before 32-bit signed integer overflow. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export interface ArmedWake {
 nextWake: string;
 delayMs: number;
 clamped: boolean;
}

export interface ArmWakeOptions {
 /** Optional floor in ms when a scheduled task is already due (prevents busy loops when dispatch cannot start it yet). */
 minDueDelayMs?: number;
 /** Optional override for current epoch ms (for deterministic testing). */
 nowMs?: number;
}

let timer: NodeJS.Timeout | null = null;
let wakeHandler: (() => void) | null = null;
let currentArmed: ArmedWake | null = null;
let dueFloor=0;

/** Returns the earliest ISO next_wake timestamp among currently scheduled tasks, or null. */
export function nextScheduledWake(): string | null {
 const row = db
  .prepare("SELECT MIN(next_wake) AS next_wake FROM tasks WHERE status='scheduled' AND next_wake IS NOT NULL")
  .get() as {next_wake?: string | null} | undefined;
 return row?.next_wake ?? null;
}

/** Computes a safe timer delay for `nextWakeIso`, clamping above MAX_TIMEOUT_MS to prevent 32-bit overflow. */
export function computeWakeDelayMs(
 nextWakeIso: string,
 nowMs = Date.now(),
 minDueDelayMs = 0,
): {delayMs: number; clamped: boolean} {
 const targetMs = Date.parse(nextWakeIso);
 if (!Number.isFinite(targetMs)) return {delayMs: Math.max(0, minDueDelayMs), clamped: false};
 const remaining = targetMs - nowMs;
 if (remaining <= 0) return {delayMs: Math.max(0, minDueDelayMs), clamped: false};
 if (remaining > MAX_TIMEOUT_MS) return {delayMs: MAX_TIMEOUT_MS, clamped: true};
 return {delayMs: remaining, clamped: false};
}

/** Cancels any armed precision wake timer. */
export function stopWakeTimer(): void {
 if (timer) clearTimeout(timer);
 timer = null;
 wakeHandler = null;
 currentArmed = null;
 dueFloor=0;
}

/** Returns metadata about the currently armed timer, if any (primarily for diagnostics and tests). */
export function activeWakeTimer(): ArmedWake | null {
 return currentArmed ? {...currentArmed} : null;
}

/**
 * Arms a single unref'd setTimeout for the earliest scheduled task (`MIN(next_wake)`).
 * Long-horizon wakes exceeding MAX_TIMEOUT_MS re-arm seamlessly until due, then invoke `onWake()`.
 */
export function armWakeTimer(onWake?: () => void, opts: ArmWakeOptions = {}): ArmedWake | null {
 if (onWake) {
  wakeHandler = onWake;
  dueFloor=opts.minDueDelayMs??0;
 }
 if(timer)clearTimeout(timer);
 timer=null;
 currentArmed=null;
 const nextWake = nextScheduledWake();
 if (!nextWake) return null;

 const nowMs = opts.nowMs ?? Date.now();
 const floor=opts.minDueDelayMs??dueFloor;
 let {delayMs, clamped} = computeWakeDelayMs(nextWake, nowMs, floor);
 // An overdue task in a busy session must not postpone another session's
 // future wake until the next capacity check.
 if(floor&&Date.parse(nextWake)<=nowMs){
  const row=db.prepare("SELECT MIN(next_wake) AS future FROM tasks WHERE status='scheduled' AND next_wake>?")
   .get(new Date(nowMs).toISOString());
  if(row?.future){
   const remaining=Date.parse(String(row.future))-nowMs;
   if(remaining>0)delayMs=Math.min(delayMs,remaining);
  }
 }
 currentArmed = {nextWake, delayMs, clamped};

 timer = setTimeout(() => {
  timer = null;
  currentArmed = null;
  if (clamped) {
   const latest = nextScheduledWake();
   if (latest && Date.parse(latest) > Date.now()) {
    armWakeTimer();
    return;
   }
  }
  const cb = wakeHandler;
  if (cb) cb();
 }, delayMs);
 timer.unref();

 return {...currentArmed};
}

/** Re-arms the precision wake timer after a task is scheduled, rescheduled, or cancelled. */
export function nudgeWakeTimer(opts: ArmWakeOptions = {}): ArmedWake | null {
 if (!wakeHandler) return null;
 return armWakeTimer(undefined, opts);
}

/**
 * Terminates any legacy external cryo daemon left over from older deployments (including chambers/longterm)
 * so upgrading to the in-process precision wake scheduler does not leave orphan background daemons running.
 */
export function retireCryo(chambersDir = join(root, 'chambers')): number {
 let retired = 0;
 let dirs: string[] = [];
 try {
  dirs = readdirSync(chambersDir);
 } catch {
  return 0;
 }
 for (const id of dirs) {
  try {
   const raw = readFileSync(join(chambersDir, id, 'timer.json'), 'utf8');
   const pid = Number(JSON.parse(raw).pid);
   if (pid > 0 && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('cryo')) {
    process.kill(pid, 'SIGTERM');
    retired++;
   }
  } catch {
   /* Not running or non-Linux /proc. */
  }
 }
 return retired;
}

/** Summary of in-process scheduled wakes for owner desk inspection (`action=wakes`). */
export function wakeScheduleStatus() {
 const rows = db
  .prepare("SELECT id,space_id,title,next_wake FROM tasks WHERE status='scheduled' AND next_wake IS NOT NULL ORDER BY next_wake ASC")
  .all() as Array<{id: string; space_id: string; title: string; next_wake: string}>;
 return {
  mode: 'in-process' as const,
  nextWake: rows[0]?.next_wake ?? null,
  scheduledTasks: rows.map(t => ({
   id: t.id.slice(0, 8),
   space: t.space_id,
   title: t.title,
   wake: t.next_wake,
  })),
 };
}
