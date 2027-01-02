// Settings, sealed credentials, collaboration defaults, session generations, owner rules, and user metadata.
import {AGENT, OWNER, profile} from '../profile.mjs';
import {db} from './connection.ts';
import {seal, unseal, now} from './crypto.ts';

let settingRead: ReturnType<typeof db.prepare> | undefined;
let credentialRead: ReturnType<typeof db.prepare> | undefined;
export function getSetting(key: string, fallback: any = null) {
 const row: any = (settingRead ??= db.prepare('SELECT value FROM settings WHERE key=?')).get(key);
 return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(key: string, value: any) {
 db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
}

/** Decrypted credential of a space, or null. Never send the result to the dashboard as-is. */
export function credential(space: string, kind: string) {
 const row: any = (credentialRead ??= db.prepare('SELECT value FROM credentials WHERE space_id=? AND kind=?')).get(space, kind);
 return row ? unseal(row.value) : null;
}

/** Inserts or replaces a sealed credential. */
export function saveCredential(space: string, kind: string, value: any) {
 db.prepare(`INSERT INTO credentials VALUES(?,?,?,?)
  ON CONFLICT(space_id, kind) DO UPDATE SET value=excluded.value, updated=excluded.updated`).run(space, kind, seal(value), now());
}

const collabDefaults = {
 aliases: [...new Set([AGENT, OWNER, profile.owner.nickname, ...(profile.owner.aliases || [])].filter(Boolean))],
 implicitReplies: true, ambientMinutes: 5, ambientDailyMax: 30, episodeMinutes: 30, pollSeconds: 90,
 maxParallel: 4, botRepliesPerHour: 20, contextMessages: 20, rotateTokens: 150000,
 ackEmoji: 'GLANCE', okEmoji: 'Get', socialEmoji: 'OBSESSED', qaEffort: 'low',
 workEffort: 'medium', maxOutputTokens: 16000, compactMinutes: 50, compactMinTokens: 30000,
};

export const collabSettings = () => ({...collabDefaults, ...getSetting('collab', {})});

export function sessionGeneration(base: string) {
 return getSetting('sessionGen', {})[base] || 0;
}

/** Older CLI versions could append a test turn to the same native session as a real one. */
export function sessionContainsTest(key: string | null) {
 return !!key && !!db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND json_extract(origin,'$.test')=1 LIMIT 1").get(key);
}

export function rotateSession(base: string) {
 const generations = getSetting('sessionGen', {});
 generations[base] = (generations[base] || 0) + 1;
 setSetting('sessionGen', generations);
 return generations[base];
}

/** Standing instructions the owner gave in plain words; injected into every matching task's system prompt. */
export function ownerRules(space: string, chatId?: string | null): any[] {
 return (getSetting('ownerRules', []) || []).filter((r: any) => r.scope === 'all' || r.scope === space || (chatId && r.scope === chatId));
}

/** Reads a namespaced JSON object from users.meta. */
export function getUserMeta(userId: string, ns: string): Record<string, any> {
 const row: any = db.prepare('SELECT meta FROM users WHERE id=?').get(userId);
 if (!row?.meta) return {};
 try {
  const all = JSON.parse(row.meta);
  const val = all && typeof all === 'object' && !Array.isArray(all) ? all[ns] : null;
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
 } catch { return {}; }
}

/** Merges a patch into a namespaced JSON object in users.meta. */
export function setUserMeta(userId: string, ns: string, patch: Record<string, any>): Record<string, any> {
 const row: any = db.prepare('SELECT meta FROM users WHERE id=?').get(userId);
 if (!row) return {};
 let all: Record<string, any> = {};
 try {
  const parsed = JSON.parse(row.meta || '{}');
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) all = parsed;
 } catch {}
 const cur = all[ns] && typeof all[ns] === 'object' && !Array.isArray(all[ns]) ? all[ns] : {};
 const next = {...cur, ...patch};
 all[ns] = next;
 db.prepare('UPDATE users SET meta=?, updated=? WHERE id=?').run(JSON.stringify(all), now(), userId);
 return next;
}
