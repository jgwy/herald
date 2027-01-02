import {teamPolicy} from '../team/policy.ts';
// Who is asking. Every permission decision starts from these: the owner himself, his own seat (his private chat), a
// primary workspace member, a member working under the owner's standing grant, a CLI member or visitor, or anyone else.
// What each of them may do: policy.ts. Where data may flow: disclosure.ts. When to ask the owner: approvals.ts.
import {isDashboardOwner, ownerSpoke, requestSource, taskAuthority, taskOrigin} from './authority.ts';
export {isDashboardOwner, ownerSpoke, ownerApproved} from './authority.ts';
import {db, getSetting} from '../store.ts';
import {profile, IS_TEAM} from '../profile.mjs';

/** Who a task works for, as tools and prompts see it: a CLI member (guest scene), the owner himself, or anyone else
 *  (members, agents, patrols). */
export type Audience = 'owner' | 'member' | 'guest';
export function taskAudience(task: any): Audience { return task?.space_id === 'guest' ? 'guest' : ownerSpoke(task) ? 'owner' : 'member'; }

/** The owner's own seat: his private chat or owner DM. Everything else, a colleague's private chat included, is an audience
 * (a colleague's DM must not skip the cross-company check). */
export function ownerSeat(origin: any) {
 return !!(origin?.privateOnly || origin?.ownerDM || (origin?.isPrivate && origin?.isOwner));
}

/** True when `senderId` is the configured owner, or in team mode is listed in ADMINS (`profile.admins` / `HERALD_ADMINS`). */
export function isAdminId(senderId: string | null | undefined, ownerId?: string | null): boolean {
 const id = String(senderId || '').trim();
 if (!id) return false;
 if (ownerId && id === ownerId) return true;
 const p = profile as any;
 if (!IS_TEAM) return false;
 const configured: string[] = Array.isArray(p?.admins)
  ? p.admins.map((x: any) => String(x || '').trim()).filter(Boolean)
  : String(process.env.HERALD_ADMINS || '').split(',').map(x => x.trim()).filter(Boolean);
 return configured.includes(id);
}

/** A task an extension's webhook created for an outside caller (extensions.ts hooks): someone else asking, never the
 *  owner (no ownerSpoke, no dashboard rights), and no chat to answer in, so its final answer is only recorded. In the
 *  private space it needs no chat permission (broker/context.ts). */
export const HOOK_PLATFORM = 'hook';
export const fromHook = (origin: any) => origin?.platform === HOOK_PLATFORM;
export const isHookId = (value: unknown): value is string =>
 typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(value);

/** Validate a stored receiver identity before granting task tools or an MCP connection. */
export function validHookOrigin(o: any): boolean {
 return fromHook(o) && isHookId(o.hook) && (o.hookConnection === undefined || isHookId(o.hookConnection))
  && o.senderType === 'app' && typeof o.senderId === 'string' && !!o.senderId.trim()
  && typeof o.messageId === 'string' && !!o.messageId.trim() && !o.test && !o.isOwner && !o.cli;
}

/** The origin for such a task. extension: the extension's name; sender: the outside agent or person (id, display name);
 *  ref: the item that caused it. Supply a verified connection ID when an extension has multiple receivers. */
export function hookOrigin(extension: string, sender: {id: string, name?: string}, ref: string, connection?: string, options?: {deduplicate?:boolean}) {
 return {platform: HOOK_PLATFORM, hook: extension, ...(options?.deduplicate && {deduplicateHook:true}), ...(connection !== undefined ? {hookConnection:connection} : {}),
  senderType: 'app', senderId: sender.id, senderName: sender.name || sender.id, messageId: ref};
}

/** True only in the owner's private seat (1v1 DM, dashboard, or owner CLI) — never in a group chat. */
export function ownerPrivateSeat(t: any): boolean {
 if (!ownerSpoke(t)) return false;
 const o = taskOrigin(t);
 if (o.sharedThread || o.globalGroup) return false;
 return ownerSeat(o) || isDashboardOwner(o) || (!!o.cli && o.cliUser === 'owner');
}
/** The primary workspace (profile.scenes[].main): its members may change setting values (never code, rules,
 *  approvals, credentials or accounts) through owner_config, see memberConfig. */
export const MAIN_SPACE: string = ((profile as any).scenes || []).find((s: any) => s?.main)?.id || '';
/** Overviews that span every company and friend (pending requests, CLI activity): the owner's own seat, the dashboard,
 *  his CLI, or the owner himself asking in the primary workspace's chats. */
export function ownerOverview(t: any): boolean {
 const o = taskOrigin(t);
 if (requestSource(t) === 'overheard') return false;
 if (ownerSeat(o) || isDashboardOwner(o) || (o.cli && o.cliUser === 'owner')) return true;
 return ownerSpoke(t) && (t.space_id === 'private' || (!!MAIN_SPACE && t.space_id === MAIN_SPACE));
}
/** A primary workspace member (a person, not a bot, not an overheard round) asked for this task: may set values. */
export function memberConfig(t: any): boolean {
 if (!MAIN_SPACE || t.space_id !== MAIN_SPACE || t.mode === 'distill' || ownerSpoke(t) || !teamPolicy(t.space_id).memberConfig) return false;
 let o: any = {}; try { o = JSON.parse(t.origin || '{}'); } catch {}
 return requestSource(t) === 'chat' && !o.requestedFromListen && !o.cli && o.senderType !== 'app' && !!(o.senderId || o.openId);
}
export const delegatedTask = (t: any) => taskAuthority(t) === 'delegated';

/** The supervisor bot (one Feishu/QQ app) receives the owner's DMs and global notifications. */
export function isSupervisor(space: string, kind: string, appId: string) {
 const s = getSetting('supervisor');
 return !!s && s.spaceId === space && s.kind === kind && s.appId === appId;
}

export function globalGroupAllowed(space: string, kind: string, c: any, _chatId: string) {
 // Team groups always run under their configured workspace policy.
 return !IS_TEAM && isSupervisor(space, kind, c.appId);
}

// CLI accounts (cli_users.role): owner (everything), friend (asks, files and what extensions offer; 'guest' is the
// old name), visitor (asks only: no paid resources, no extension tools, files only as attachments to a question).
export type CliTier = 'owner' | 'friend' | 'visitor';
export const tierOf = (u: any): CliTier => u?.role === 'owner' ? 'owner' : u?.role === 'friend' || u?.role === 'guest' ? 'friend' : 'visitor';
export const CLI_ROLES = ['friend', 'visitor'];

/** Administrative commands accept an account ID or an unambiguous display name. */
export function findCliAccount(selector: string): any {
 const byId = db.prepare('SELECT * FROM cli_users WHERE id=?').get(selector);
 if (byId) return byId;
 const byName = db.prepare('SELECT * FROM cli_users WHERE name=? LIMIT 2').all(selector);
 if (byName.length === 1) return byName[0];
 if (byName.length > 1) throw Object.assign(new Error('多个账号同名，请使用账号 ID'), {statusCode:409});
 throw Object.assign(new Error('没有这个命令行账号'), {statusCode:404});
}

export function activeCliTier(id: string | null): CliTier | null {
 const row = id && db.prepare("SELECT role FROM cli_users WHERE id=? AND status='active'").get(id);
 return row ? tierOf(row) : null;
}
export const tierOfUser = (id: string | null): CliTier => activeCliTier(id) ?? 'visitor';

/** The CLI account linked to a chat sender (cli_links), or null. */
export function linkedCliAccount(origin: any): {id: string, name: string, role: string} | null {
 if (!origin?.platform || !origin?.senderId || origin.cli) return null;
 try {
  return (db.prepare("SELECT u.id,u.name,u.role FROM cli_links l JOIN cli_users u ON u.id=l.user_id WHERE l.platform=? AND l.app_id=? AND l.sender_id=? AND u.status='active'")
   .get(origin.platform, origin.appId || '', origin.senderId) as any) || null;
 } catch { return null; }
}
/** Where a CLI account's person is on chat (cli_links): "platform/app · open id" lines. */
export function linkedChatIdentities(userId: string | null): any[] {
 if (!userId) return [];
 try { return db.prepare('SELECT platform,app_id,sender_id FROM cli_links WHERE user_id=?').all(userId) as any[]; } catch { return []; }
}
