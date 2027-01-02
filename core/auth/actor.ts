import {db} from '../store.ts';
import {isLocale} from '../i18n/shared.ts';
import {OWNER} from '../profile.mjs';
import {normalizeRole, spacesForUser, type Actor} from './guard.ts';

let account: ReturnType<typeof db.prepare> | undefined;
export function actorForUserId(userId: string): Actor | null {
 if (!userId) return null;
 const uid = String(userId);
 const row: any = (account ??= db.prepare(`SELECT id, username, display_name, role, status,
  CASE WHEN json_valid(meta) THEN json_extract(meta,'$.language.locale') END locale,
  CASE WHEN json_valid(meta) THEN json_extract(meta,'$.language.replyLocale') END replyLocale FROM users WHERE id=?`)).get(uid);
 if (row) {
  if (row.status && row.status !== 'active') return null;
  const role = normalizeRole(row.role);
  return {
   userId: String(row.id),
   ...(isLocale(row.locale) ? {locale:row.locale} : {}),
   ...(isLocale(row.replyLocale) ? {replyLocale:row.replyLocale} : {}),
   displayName: String(row.display_name || row.username || uid),
   role,
   spaces: spacesForUser(String(row.id), role),
   isOwner: role === 'owner',
  };
 }
 // Legacy single-admin DBs may not have an `owner` row in `users` yet.
 if (uid === 'owner') {
  return {
   userId: 'owner',
   displayName: OWNER || 'owner',
   role: 'owner',
   spaces: spacesForUser('owner', 'owner'),
   isOwner: true,
  };
 }
 return null;
}

/** A retained SDK identity can lose access, never gain spaces from an earlier narrower view. */
export function refreshActor(actor: Actor): Actor {
 if (!actor?.userId) throw Object.assign(new Error('请先登录'),{statusCode:401});
 const live = actorForUserId(actor.userId);
 if (!live || live.role !== actor.role) {
  throw Object.assign(new Error('账号或权限已变更，请重新登录'),{statusCode:403});
 }
 const granted = new Set(actor.spaces);
 live.spaces = live.spaces.filter(id => granted.has(id));
 return live;
}
