// Where data may flow. A task is tainted with the scopes it read (taint); a reply or message may go to a chat only when
// that chat's audience may see all of them (disclosable), unless the owner released his own work. The knowledge
// library follows the same rule: what a task may read and write.
import {db} from '../store.ts';
import {fromHook, ownerSeat} from './who.ts';

/** Taint labels record which data a task has read; delivery compares them with the audience of the target chat. */
export function taint(taskId: string, labels: (string | null | undefined)[]) {
 const t: any = db.prepare('SELECT taint FROM tasks WHERE id=?').get(taskId);
 if (!t) return;
 const set = new Set<string>(JSON.parse(t.taint || '[]'));
 const size = set.size;
 for (const label of labels) if (label) set.add(label);
 if (set.size !== size) db.prepare('UPDATE tasks SET taint=? WHERE id=?').run(JSON.stringify([...set].sort()), taskId);
}

/** Ordinary company groups may see that company plus shared knowledge. Personal data (private) never goes to a group. */
export function audience(origin: any) {
 return ownerSeat(origin) ? null : new Set([origin?.configSpace, 'shared']);
}

/** Work the owner started and approved is his to publish: he decides where his own material goes. */
export function ownerReleased(task: any) {
 const o = JSON.parse(task.origin || '{}');
 return task.mode === 'work' && !!task.approved && (o.isOwner === true || o.platform === 'dashboard');
}

/** The owner's global-entry groups may see every company, but never private or owner-IM material. */
export function disclosable(task: any, origin = JSON.parse(task.origin || '{}')) {
 const allowed = audience(origin);
 if (!allowed) return true;
 const labels = JSON.parse(task.taint || '[]') as string[];
 return origin.globalGroup
  ? labels.every(l => l !== 'private' && l !== 'owner-im')
  : labels.every(l => allowed.has(l));
}

// ---- knowledge library scopes
/** Every scope of the library: private, shared and one per scene. */
export const libraryScopes = () => ['private', 'shared', ...(db.prepare("SELECT id FROM spaces WHERE id!='private'").all() as any[]).map(r => r.id)].filter((v, i, a) => a.indexOf(v) === i);
/** Friends' guest scene reads nothing but its own (empty) scope — not even the shared pages. */
export function readableScopes(space: string) {
 if (space === 'private') return libraryScopes();
 if (space === 'guest') return ['guest'];
 if (space === 'shared') return ['shared'];
 return [space, 'shared'];
}
/** The space whose library a task reads as: a webhook's task (fromHook) only the shared scope, whatever its own space. */
export function readSpace(t: any) {
 let origin: any = {};
 try { origin = JSON.parse(t?.origin || '{}'); } catch {}
 return fromHook(origin) ? 'shared' : t.space_id;
}
/** Where a task may write, given what it read: company material stays in that company; the owner's own work may go anywhere. */
export function writableScopes(t: any) {
 if (ownerReleased(t)) return libraryScopes();
 const labels: string[] = JSON.parse(t.taint || '[]'); const within = (set: string[]) => labels.every(l => set.includes(l));
 if (t.space_id !== 'private') return [t.space_id, ...(within(['shared']) ? ['shared'] : [])];
 return ['private', ...libraryScopes().filter(s => s !== 'private' && s !== 'shared' && within([s, 'shared'])), ...(within(['shared']) ? ['shared'] : [])];
}
