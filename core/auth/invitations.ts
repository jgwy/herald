// A verified external identity is necessary but never sufficient to join a team.
import {randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {db, event, hash, now} from '../store.ts';
import {fail} from '../extension-loader.ts';
import {publicAuthProviders} from '../extension-hooks.ts';
import {actorForUserId} from './actor.ts';
import {dashboardInitialized, isTeamMode, readableSpaces, requireRole, writableSpaces, type Actor} from './guard.ts';

export type Binding = readonly [provider: string, tenant: string, subject: string];

function permitted(list: string | undefined, id: string) {
 return !!list?.split(',').some(entry => entry.trim() === id);
}

/** A provider cannot enable itself. Only expose actions possible on this deployment right now. */
export function enrollmentProviders() {
 const ready = dashboardInitialized();
 return publicAuthProviders().map(p => ({
  ...p,
  ...(!ready && permitted(process.env.HERALD_OWNER_CLAIM_PROVIDERS, p.id) && {ownerClaim: true}),
  ...(ready && isTeamMode() && permitted(process.env.HERALD_TEAM_INVITE_PROVIDERS, p.id) && {teamInvite: true}),
 }));
}

const invitation = z.strictObject({
 provider: z.string().min(1).max(40),
 tenant: z.string().trim().max(256).default(''),
 subject: z.string().trim().min(1).max(512).optional(),
 displayName: z.string().trim().min(1).max(80),
 role: z.enum(['member', 'guest']),
 spaces: z.array(z.strictObject({spaceId: z.string().min(1), role: z.enum(['member', 'viewer'])})).min(1).max(100),
});
type Invitation = z.infer<typeof invitation>;

function checkAccess(actor: Actor, input: Invitation) {
 requireRole({actor}, ['owner', 'admin']);
 const readable = new Set(readableSpaces(actor));
 const writable = new Set(writableSpaces(actor));
 const seen = new Set<string>();
 for (const {spaceId, role} of input.spaces) {
  if (seen.has(spaceId)) throw fail('空间重复');
  seen.add(spaceId);
  if (spaceId === 'private' || !readable.has(spaceId) || (role === 'member' && !writable.has(spaceId))) {
   throw fail('无法授予该空间权限', 403);
  }
  if (input.role === 'guest' && role !== 'viewer') throw fail('访客只能获得只读权限');
 }
}

export function issueInvitation(actor: Actor, body: unknown) {
 const input = invitation.parse(body);
 if (!enrollmentProviders().some(p => p.id === input.provider && p.teamInvite)) throw fail('该登录方式未开放团队邀请', 403);
 checkAccess(actor, input);
 const id = randomUUID();
 const token = randomBytes(24).toString('base64url');
 const expires = Date.now() + 24 * 60 * 60_000;
 db.prepare('DELETE FROM team_invitations WHERE expires<=?').run(Date.now());
 db.prepare(`INSERT INTO team_invitations(id,token_hash,issuer,provider,tenant,subject,display_name,role,spaces,expires)
  VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, hash(token), actor.userId, input.provider, input.tenant, input.subject ?? null,
   input.displayName, input.role, JSON.stringify(input.spaces), expires);
 event('auth', `${actor.userId} 创建了团队邀请（${input.provider} / ${input.role}）`);
 return {id, token, expires};
}

export function invitationSummary() {
 const providers = enrollmentProviders().filter(p => p.teamInvite).map(({id, label}) => ({id, label}));
 const invitations = db.prepare(`SELECT id,provider,display_name AS displayName,role,expires,spaces FROM team_invitations
  WHERE expires>? ORDER BY expires`).all(Date.now()).map(row => ({...row, spaces: JSON.parse(String(row.spaces))}));
 return {providers, invitations};
}

/** Called inside the same transaction as binding the identity. Recheck the issuing admin's current rights. */
export function redeemInvitation(token: string, [provider, tenant, subject]: Binding) {
 const row = db.prepare(`DELETE FROM team_invitations WHERE token_hash=? AND expires>? AND provider=? AND tenant=?
  AND (subject IS NULL OR subject=?) RETURNING *`).get(hash(token), Date.now(), provider, tenant, subject);
 if (!row) throw fail('邀请码无效、已过期或与登录身份不匹配', 403);
 const issuer = actorForUserId(String(row.issuer));
 if (!issuer) throw fail('邀请人账号不可用', 403);
 const input = invitation.parse({provider, tenant, displayName: row.display_name, role: row.role, spaces: JSON.parse(String(row.spaces))});
 checkAccess(issuer, input);
 const id = 'u-' + randomUUID();
 const ts = now();
 db.prepare('INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)').run(id, input.displayName, input.role, ts, ts);
 const add = db.prepare('INSERT INTO space_members(space_id,user_id,role,created) VALUES(?,?,?,?)');
 for (const entry of input.spaces) add.run(entry.spaceId, id, entry.role, ts);
 return id;
}
