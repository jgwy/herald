// Live presence tracking for Web / Desktop dashboard clients.
// Combines active SSE stream count with foreground focus heartbeats (/api/chat/presence)
// so callers can tell whether the user is actively viewing the Web Chat UI.

interface ClientPresence {
 active: boolean;
 view: string;
 threadId: string;
 seenAt: number;
}

const STALE_CLIENT_MS = 180_000;
const DEFAULT_ACTIVE_MS = 90_000;

let activeSseCount = 0;
let lastActiveAt = 0;
const clients = new Map<string, ClientPresence>();

function pruneStale(nowMs: number) {
 for (const [id, entry] of clients) {
  if (nowMs - entry.seenAt > STALE_CLIENT_MS) clients.delete(id);
 }
}

export function sseClientConnected() {
 activeSseCount++;
}

export function sseClientDisconnected() {
 activeSseCount = Math.max(0, activeSseCount - 1);
 if (activeSseCount === 0) {
  for (const entry of clients.values()) entry.active = false;
 }
}

export function recordWebPresence(opts: {
 clientId: string;
 active: boolean;
 view?: string;
 threadId?: string;
}) {
 const nowMs = Date.now();
 pruneStale(nowMs);
 const id = String(opts.clientId || 'default').slice(0, 80);
 const active = Boolean(opts.active);
 clients.set(id, {
  active,
  view: String(opts.view || '').slice(0, 40),
  threadId: String(opts.threadId || '').slice(0, 80),
  seenAt: nowMs,
 });
 if (active) lastActiveAt = nowMs;
}

/** True when at least one SSE client is connected and reported foreground focus within `maxAgeMs`. */
export function isWebOwnerPresent(maxAgeMs = DEFAULT_ACTIVE_MS): boolean {
 if (activeSseCount <= 0) return false;
 const nowMs = Date.now();
 pruneStale(nowMs);
 for (const entry of clients.values()) {
  if (entry.active && nowMs - entry.seenAt <= maxAgeMs) return true;
 }
 return false;
}

export const isOwnerActiveWeb = isWebOwnerPresent;

export function webPresenceStatus(maxAgeMs = DEFAULT_ACTIVE_MS) {
 const nowMs = Date.now();
 pruneStale(nowMs);
 let activeClients = 0;
 for (const entry of clients.values()) {
  if (entry.active && nowMs - entry.seenAt <= maxAgeMs) activeClients++;
 }
 return {
  sseCount: activeSseCount,
  activeClients,
  present: activeSseCount > 0 && activeClients > 0,
  lastActiveAt,
 };
}

export function resetWebPresenceForTests() {
 activeSseCount = 0;
 lastActiveAt = 0;
 clients.clear();
}
