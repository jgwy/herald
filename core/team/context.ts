// One projection for extensions, routing, skill mounts and worker admission. It contains
// no connection configuration, tokens, personal messages or inherited role overrides.
import {INSTANCE_TAG} from '../db/connection.ts';
import {ownerSpoke, requestSource, taskAuthority, taskOrigin, type RequestSource, type TaskAuthority} from '../access/authority.ts';

export type TeamContext = Readonly<{
 instance: string;
 spaceId: string;
 userId: string | null;
 source: RequestSource;
 authority: TaskAuthority;
 visibility: 'private' | 'space' | 'public' | 'system';
}>;

export function teamContext(task: any): TeamContext {
 const o = taskOrigin(task);
 const {mode, space_id, session_key, approved} = task;
 task = {origin: o, mode, space_id, session_key, approved};
 const source = requestSource(task);
 const spaceId = String(task.space_id || '');
 const authority = taskAuthority(task);
 let userId: string | null = null;
 let visibility: TeamContext['visibility'] = 'system';
 if (task.mode === 'distill' || o.internal || o.background || o.ownerAnswerId || o.test) {
  visibility = 'system';
 } else if (source === 'hook' || spaceId === 'guest') {
  visibility = 'public';
 } else if (source === 'chat' || source === 'overheard') {
  visibility = o.isPrivate && source === 'chat' ? 'private' : 'space';
  if (source === 'chat') userId = ownerSpoke(task) ? 'owner' : o.teamUserId || null;
 } else if (source === 'web' || source === 'dashboard') {
  userId = o.userId || (ownerSpoke(task) ? 'owner' : null);
  visibility = o.sharedThread ? 'space' : 'private';
 } else if (source === 'cli' && ownerSpoke(task)) {
  userId = 'owner';
  visibility = 'private';
 }
 return Object.freeze({instance: INSTANCE_TAG || 'default', spaceId, source, authority, userId, visibility});
}
