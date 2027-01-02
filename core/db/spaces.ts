// Scene (space) model and derived connector cards.
import {allChannels} from '../channel.ts';
import {profile} from '../profile.mjs';
import {db} from './connection.ts';

/** A connection card id: a channel's id, 'gitlab', or an extension's or harness's card. */
export type Connector = string;
/** Connector cards added by extensions (extensions.ts): id and the scenes (space kinds or ids, or 'all') that show it. */
export const extraConnectors: {id: string, scenes: string[] | 'all', order?: 'first' | 'last'}[] = [];
/** A scene's platform: the id of its primary channel (channels/<id>/). */
export type Platform = string;

export interface Space {
 id: string;
 name: string;
 kind: 'private' | 'shared' | 'company' | 'guest';
 platform: Platform | null;
 position: number;
 created: string;
}

function coreConnectors(space: Pick<Space, 'id' | 'kind' | 'platform'>, hasGitlab: boolean): Connector[] {
 if (space.kind === 'private' || space.kind === 'shared' || space.kind === 'guest') return [];
 const all = allChannels();
 const own = all.filter(c => c.scenes.primary && c.id === space.platform).map(c => c.id);
 const also = all.filter(c => c.scenes.alsoOn?.includes(String(space.platform))).map(c => c.id);
 const git = hasGitlab || space.id === profile.gitlab.scene ? ['gitlab'] : [];
 return [...own, ...git, ...also];
}

/** Connectors a scene can configure. */
export function connectorsFor(space: Pick<Space, 'id' | 'kind' | 'platform'>, hasGitlab: boolean): Connector[] {
 const extra = extraConnectors
  .filter(c => c.scenes === 'all' || c.scenes.includes(space.kind) || c.scenes.includes(space.id))
  .map(c => c.id);
 const order = new Map(extraConnectors.map(c => [c.id, c.order]));
 const rank = (c: string) => order.get(c) === 'first' ? 0 : order.get(c) === 'last' ? 2 : 1;
 return [...coreConnectors(space, hasGitlab), ...extra]
  .map((c, i) => [c, i] as const)
  .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1])
  .map(([c]) => c);
}

/** All scenes in dashboard order, each with its derived connectors. */
export function listSpaces(): (Space & {connectors: Connector[]})[] {
 const gitlab = new Set((db.prepare("SELECT space_id FROM credentials WHERE kind='gitlab'").all() as any[]).map(r => r.space_id));
 const spaces = db.prepare('SELECT id,name,kind,platform,position,created FROM spaces ORDER BY position, created').all() as any[];
 return spaces.map(s => ({...s, connectors: connectorsFor(s, gitlab.has(s.id))}));
}

/** One scene with its connectors, or null. */
export function getSpace(id: string): (Space & {connectors: Connector[]}) | null {
 const s: any = db.prepare('SELECT id,name,kind,platform,position,created FROM spaces WHERE id=?').get(id);
 if (!s) return null;
 const hasGitlab = !!db.prepare("SELECT 1 FROM credentials WHERE space_id=? AND kind='gitlab'").get(id);
 return {...s, connectors: connectorsFor(s, hasGitlab)};
}

export function nextSpacePosition() {
 const r: any = db.prepare('SELECT COALESCE(MAX(position),0) p FROM spaces').get();
 return r.p + 1;
}
