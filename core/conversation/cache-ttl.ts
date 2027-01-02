// A prompt prefix belongs to the previous execution, even when the next task picks a different model.
import type {CacheTtlContext} from '../extension-types.ts';
import {extensionCacheTtlMs} from '../extension-hooks.ts';
import {executionProfile} from '../execution/profiles.ts';
import {profile} from '../profile.mjs';
import {getSetting} from '../store.ts';

export const DEFAULT_CACHE_TTL_MS = 60 * 60e3;
// Bound both the sessionRuns settings record and the transfer query's lookback.
export const MAX_CACHE_TTL_MS = 24 * DEFAULT_CACHE_TTL_MS;

export function effectiveCacheTtlMs(context: CacheTtlContext = {}): number {
 const configured = context.profileId
  ? executionProfile(context.profileId)?.cacheTtlMs
  : undefined;
 const fallback = [configured, profile.cacheTtlMs, DEFAULT_CACHE_TTL_MS]
  .find(ms => Number.isSafeInteger(ms) && ms >= 0);
 return Math.min(MAX_CACHE_TTL_MS, extensionCacheTtlMs(context, fallback));
}

export function previousRun(sessionKey: string, forkFrom?: string | null, spaceId?: string) {
 const runs = getSetting('sessionRuns', {}) || {};
 const run = runs[sessionKey] || (forkFrom && runs[forkFrom]) || runs[sessionKey.split('~')[0]];
 return run && (!spaceId || !run.spaceId || run.spaceId === spaceId) ? run : null;
}

/** A task row provides the fallback for earlier services and for a pruned sessionRuns entry. */
export function cacheWindow(sessionKey: string, spaceId: string, last: any, run = previousRun(sessionKey, null, spaceId)) {
 if (run?.spaceId && run.spaceId !== spaceId) run = null;
 const context: CacheTtlContext = {
  sessionKey, spaceId, harness: run?.harness ?? last?.executor, profileId: run?.profileId ?? last?.execution_profile,
  providerId: run?.providerId ?? last?.execution_provider, role: run?.role ?? last?.execution_role,
  model: run?.model, at: run?.at ?? last?.updated,
 };
 const ttlMs = effectiveCacheTtlMs(context);
 const ageMs = Date.now() - Date.parse(context.at || '');
 return {context, ttlMs, ageMs, warm: ageMs >= 0 && ageMs < ttlMs};
}

// Optional host decisions. A suggestion is only an ID: the host resolves it
// and checks current audience, visibility and conversation generation.
export interface SessionPolicy {
 handoff: Readonly<{turns:number; maxAgeMs:number; requestTail:(latest:boolean)=>number}>;
 rotate(tokens: number, chat: boolean, cache: ReturnType<typeof cacheWindow>): boolean;
 preferPrevious(role: string, previousRole: string | undefined, mode: string, digest: boolean): boolean;
 suggestions(space: string, chat: string, sender: string, current: string): Iterable<string>;
}

let policy: SessionPolicy | undefined;
export const sessionPolicy = () => policy;
export function registerSessionPolicy(next: SessionPolicy) {
 if (policy && policy !== next) throw Error('A session policy is already installed');
 policy = next;
}

const sessionControls = new Set(['compactMinutes', 'compactMinTokens', 'episodeMinutes']);
export const hasCollabSetting = (key: string) => !!policy || !sessionControls.has(key);
