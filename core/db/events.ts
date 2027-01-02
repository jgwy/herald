// Event log persistence, live SSE listener registry, blocked-alert throttling, and domain event dispatch.
// Keeps core/db strictly free of upward static imports into access, channel, team, i18n, or extension layers.
import {createRequire} from 'node:module';
import {domainEvents, type OwnerAlertKind} from '../events/bus.ts';
import {db} from './connection.ts';
import {now} from './crypto.ts';

/** Called after every event; the dashboard's SSE stream subscribes here. */
export const listeners = new Set<(kind: string, space?: string | null, taskId?: string | null) => void>();

const BLOCKED_ALERT_WINDOW_MS = 10 * 60e3;
const recentBlockedAlerts = new Map<string, number>();

/** Suppresses identical repeated blocked owner alerts within a 10-minute window. */
export function shouldThrottleBlockedAlert(space: string | null, message: string, windowMs = BLOCKED_ALERT_WINDOW_MS): boolean {
 const t = Date.now();
 for (const [k, at] of recentBlockedAlerts) {
  if (t - at >= windowMs) recentBlockedAlerts.delete(k);
 }
 const key = `${space || ''}:${message.slice(0, 160)}`;
 const prev = recentBlockedAlerts.get(key);
 if (prev && t - prev < windowMs) return true;
 recentBlockedAlerts.set(key, t);
 return false;
}

const taskEvents = new Set(['task', 'approval', 'running', 'blocked', 'complete', 'scheduled']);
const ownerAlertKinds = new Set<OwnerAlertKind>(['question', 'blocked', 'complete']);

let initializing = false;

/**
 * Ensures upper-layer event subscribers are wired when DB helpers are called directly in standalone
 * processes or unit tests that bypass core/main.ts startup. Zero static import dependency.
 */
function ensureSubscribers() {
 if (domainEvents.hasDefaultSubscribers() || initializing) return;
 initializing = true;
 try {
  const req = createRequire(import.meta.url);
  const mod = req('../events/subscribers.ts') as {initEventSubscribers?: () => void};
  mod.initEventSubscribers?.();
 } catch {
  // An import during initialization can fail transiently. Retry on the next event.
 } finally {
  initializing = false;
 }
}

/** A retry or handover is logged as progress for CLI consumers, but still changes task state. */
export function publishTaskState(task: string, kind = 'task', ts = now()) {
 ensureSubscribers();
 domainEvents.emit('taskState', {taskId: task, kind, ts});
}

export function event(kind: string, message: string, space: string | null = null, task: string | null = null, options?: {announced?: boolean}) {
 const ts = now();
 db.prepare('INSERT INTO events(space_id,task_id,kind,message,created) VALUES(?,?,?,?,?)').run(space, task, kind, message, ts);
 for (const listener of listeners) {
  try { listener(kind, space, task); } catch { /* a broken dashboard stream must not break the caller */ }
 }
 domainEvents.emit('eventWrite', {kind, message, spaceId: space, taskId: task, ts, announced: options?.announced});
 if (task && taskEvents.has(kind)) publishTaskState(task, kind, ts);

 // Questions and blocks (and completions of dashboard tasks) are pushed to the owner via domain subscribers.
 if (options?.announced || !task || !ownerAlertKinds.has(kind as OwnerAlertKind)) return;
 ensureSubscribers();
 domainEvents.emit('ownerAlert', {kind: kind as OwnerAlertKind, message, spaceId: space, taskId: task, ts});
}
