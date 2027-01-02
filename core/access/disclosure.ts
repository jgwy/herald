import {ownerReleased,taskOrigin} from './authority.ts';
export {ownerReleased} from './authority.ts';
// Where data may flow. A task is tainted with the scopes it read (taint); a reply or message may go to a chat only when
// that chat's audience may see all of them (disclosable), unless the owner released his own work. The knowledge
// library follows the same rule: what a task may read and write.
import {db} from '../store.ts';
import {profile} from '../profile.mjs';
import {fromHook, ownerSeat} from './who.ts';

/** Spaces configured to share read-only context with `space` (profile.sharedContext: groups of space ids). */
export function peerSpaces(space: string): string[] {
 const groups = ((profile as any).sharedContext || []) as string[][];
 const peers = new Set<string>([space]);
 for (const g of groups) if (Array.isArray(g) && g.includes(space)) for (const s of g) peers.add(s);
 return [...peers];
}

/** Taint labels record which data a task has read; delivery compares them with the audience of the target chat. */
export function taint(taskId: string, labels: (string | null | undefined)[]) {
 const t: any = db.prepare('SELECT taint FROM tasks WHERE id=?').get(taskId);
 if (!t) return;
 const set = new Set<string>(JSON.parse(t.taint || '[]'));
 const size = set.size;
 for (const label of labels) if (label) set.add(label);
 if (set.size === size) return;
 const updated=db.prepare('UPDATE tasks SET taint=? WHERE id=? RETURNING origin').get(JSON.stringify([...set].sort()), taskId);
 // A later turn could otherwise resume the same native session and read the restricted material.
 const origin=taskOrigin(updated);
 if (origin.connectionGrantId && [...set].some(scope=>scope!=='shared' || origin.knowledge!=='shared')) {
  db.prepare('UPDATE connection_bindings SET expires=0 WHERE id=?').run(origin.connectionGrantId);
 }
}

/** Ordinary company groups may see their company, configured peer spaces' context, and shared knowledge. Personal data (private) never goes to a group. */
export function audience(origin: any) {
 return ownerSeat(origin) ? null : new Set([...(origin?.configSpace ? peerSpaces(origin.configSpace) : [origin?.configSpace]), 'shared']);
}

/** The owner's global-entry groups may see every company, but never private or owner-IM material. */
export function disclosable(task: any, origin = JSON.parse(task.origin || '{}')) {
 const allowed = audience(origin);
 const source = taskOrigin(task);
 if (source?.connectionGrantId && source.connectionGrantId !== origin.connectionGrantId) return false;
 if (!allowed) return true;
 const labels = JSON.parse(task.taint || '[]') as string[];
 return origin.globalGroup
  ? labels.every(l => l !== 'private' && l !== 'owner-im')
  : labels.every(l => allowed.has(l));
}

// ---- knowledge library scopes
/** Every scope of the library: private, shared and one per scene. */
export const libraryScopes = () => ['private', 'shared', ...(db.prepare("SELECT id FROM spaces WHERE id!='private'").all() as any[]).map(r => r.id)].filter((v, i, a) => a.indexOf(v) === i);
/** A Web membership grants one exact library. Even an assignment to 'private'
 * does not give a member the owner's cross-company dashboard context. */
export type LibraryReader = string | {scope: string | null};
export function readableScopes(space: LibraryReader) {
 if (typeof space !== 'string') return space.scope ? [space.scope] : [];
 if (space === 'private') return libraryScopes();
 if (space === GLOBAL_GROUP_READER) return libraryScopes().filter(s => s !== 'private');
 if (space === 'guest') return ['guest'];
 if (space === 'shared') return ['shared'];
 return [...peerSpaces(space), 'shared'];
}
// Global groups use the private execution space but can only read non-private library scopes.
export const GLOBAL_GROUP_READER = 'global-group';
/** The space whose library a task reads as: a webhook's task (fromHook) only the shared scope, whatever its own space. */
export function readSpace(t: any): LibraryReader {
 const origin=taskOrigin(t);
 if (origin.connectionGrantId && origin.knowledge !== 'shared') return {scope:null};
 if (fromHook(origin)) return 'shared';
 if (origin.platform === 'web') return {scope: t.space_id};
 return origin.globalGroup && !origin.isPrivate ? GLOBAL_GROUP_READER : t.space_id;
}
/** Where a task may write, given what it read: company material stays in that company; the owner's own work may go anywhere. */
export function writableScopes(t: any) {
 const origin=taskOrigin(t);
 if (origin.connectionGrantId) return [];
 if (origin.platform === 'web') return [t.space_id];
 if (ownerReleased(t)) return libraryScopes();
 const labels: string[] = JSON.parse(t.taint || '[]'); const within = (set: string[]) => labels.every(l => set.includes(l));
 if (t.space_id !== 'private') return [t.space_id, ...(within(['shared']) ? ['shared'] : [])];
 return ['private', ...libraryScopes().filter(s => s !== 'private' && s !== 'shared' && within([s, 'shared'])), ...(within(['shared']) ? ['shared'] : [])];
}
