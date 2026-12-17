// Who is asking. Every permission decision starts from these: the owner himself, his own seat (his private chat), a
// main-company member, a member working under the owner's standing grant, a CLI friend or visitor, or anyone else.
// What each of them may do: policy.ts. Where data may flow: disclosure.ts. When to ask the owner: approvals.ts.
import {db, getSetting, setSetting, now} from '../store.ts';
import {profile} from '../profile.mjs';

/** Who a task works for, as tools and prompts see it: a CLI friend (guest scene), the owner himself, or anyone else
 *  (members, agents, patrols). */
export type Audience = 'owner' | 'member' | 'guest';
export function taskAudience(task: any): Audience { return task?.space_id === 'guest' ? 'guest' : ownerSpoke(task) ? 'owner' : 'member'; }

/** The owner's own seat: his private chat or owner DM. Everything else, a colleague's private chat included, is an audience
 * (a colleague's DM must not skip the cross-company check). */
export function ownerSeat(origin: any) {
 return !!(origin?.privateOnly || origin?.ownerDM || (origin?.isPrivate && origin?.isOwner));
}

/** A task an extension's webhook created for an outside caller (extensions.ts hooks): someone else asking, never the
 *  owner (no ownerSpoke, no dashboard rights), and no chat to answer in, so its final answer is only recorded. In the
 *  private space it needs no chat permission (broker/context.ts). */
export const HOOK_PLATFORM = 'hook';
export const fromHook = (origin: any) => origin?.platform === HOOK_PLATFORM;
/** The origin for such a task. extension: the extension's name; sender: the outside agent or person (id, display name);
 *  ref: the item that caused it (a delivery or event id), shown to the model as the message id. */
export function hookOrigin(extension: string, sender: {id: string, name?: string}, ref: string) {
 return {platform: HOOK_PLATFORM, hook: extension, senderType: 'app', senderId: sender.id, senderName: sender.name || sender.id, messageId: ref};
}

/** Owner's standing grant: members of this company (or this chat) may have Herald do ordinary work without asking each time. */
export function memberWork(space: string, chatId?: string | null): boolean {
 const s = getSetting('memberWork', {}) || {};
 return !!(s.spaces?.[space] || (chatId && s.chats?.[chatId]));
}
export function setMemberWork(scope: 'space' | 'chat', id: string, on: boolean) {
 const s = getSetting('memberWork', {}) || {}; const k = scope === 'space' ? 'spaces' : 'chats';
 s[k] = {...(s[k] || {})}; if (on) s[k][id] = now(); else delete s[k][id];
 setSetting('memberWork', s);
}
/** The task was started by the owner himself (his own message, his dashboard or CLI), not on someone else's behalf. */
export function ownerSpoke(t: any): boolean {
 let o: any = {}; try { o = JSON.parse(t.origin || '{}'); } catch {}
 if (o.delegated || o.implicit || t.mode === 'distill') return false;
 return !!(o.isOwner || o.platform === 'dashboard' || (o.cli && o.cliUser === 'owner'));
}
/** Someone else's request the owner himself approved, this very one (decide(), the dashboard; not a standing grant, not
 *  a webhook or a guest). It may write out (egress.ts) and propose an extension (policy.ts config.change). */
export function ownerApproved(t: any): boolean {
 let o: any = {}; try { o = JSON.parse(t.origin || '{}'); } catch {}
 return o.ownerApproved === true && !fromHook(o) && !o.implicit && t.space_id !== 'guest' && t.mode === 'work' && !!t.approved;
}
/** The main company's scene (profile.scenes[].main): its members may change setting values (never code, rules,
 *  approvals, credentials or accounts) through owner_config, see memberConfig. */
export const MAIN_SPACE: string = ((profile as any).scenes || []).find((s: any) => s?.main)?.id || '';
/** Overviews that span every company and friend (pending requests, friends' jobs): the owner's own seat, the dashboard,
 *  his CLI, or the owner himself asking in the main company's chats. */
export function ownerOverview(t: any): boolean {
 let o: any = {}; try { o = JSON.parse(t?.origin || '{}'); } catch {}
 if (ownerSeat(o) || o.platform === 'dashboard' || (o.cli && o.cliUser === 'owner')) return true;
 return ownerSpoke(t) && (t.space_id === 'private' || (!!MAIN_SPACE && t.space_id === MAIN_SPACE));
}
/** A main-company member (a person, not a bot, not an overheard round) asked for this task: may set values. */
export function memberConfig(t: any): boolean {
 if (!MAIN_SPACE || t.space_id !== MAIN_SPACE || t.mode === 'distill' || ownerSpoke(t)) return false;
 let o: any = {}; try { o = JSON.parse(t.origin || '{}'); } catch {}
 return !o.implicit && !o.cli && o.senderType !== 'app' && !!(o.senderId || o.openId);
}
/** Work a member started under that grant (not the owner himself). */
export const delegatedTask = (t: any): boolean => { try { return !!JSON.parse(t.origin || '{}').delegated; } catch { return false; } };

/** The supervisor bot (one Feishu/QQ app) receives the owner's DMs and global notifications. */
export function isSupervisor(space: string, kind: string, appId: string) {
 const s = getSetting('supervisor');
 return !!s && s.spaceId === space && s.kind === kind && s.appId === appId;
}

export function globalGroupAllowed(space: string, kind: string, c: any, _chatId: string) {
 return isSupervisor(space, kind, c.appId);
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
