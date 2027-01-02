// Role-based access control (RBAC) helpers for multi-user / team mode.
// Personal mode populates a synthetic `owner` actor so every route check passes seamlessly.
import {db} from '../store.ts';
import {IS_TEAM} from '../profile.mjs';
import {sharedTurn, sharedDataAllowed} from '../team/threads.ts';
import {pluginAuthorize} from '../extension-loader.ts';

export type ActorRole = 'owner' | 'admin' | 'member' | 'guest';

export interface Actor {
 locale?: import('../i18n/shared.ts').Locale | null;
 replyLocale?: import('../i18n/shared.ts').Locale | null;
 userId: string;
 displayName: string;
 role: ActorRole;
 spaces: string[];
 isOwner: boolean;
}

const VALID_ROLES = new Set<ActorRole>(['owner', 'admin', 'member', 'guest']);

export function normalizeRole(raw: unknown): ActorRole {
 const r = String(raw || 'member').trim().toLowerCase() as ActorRole;
 return VALID_ROLES.has(r) ? r : 'member';
}

/** Whether the dashboard has completed initial administrator setup. */
export function dashboardInitialized(): boolean {
 return !!db.prepare("SELECT id FROM admin UNION ALL SELECT id FROM users WHERE id='owner' LIMIT 1").get();
}

/** @deprecated Kept for extensions checking administrator setup. Use dashboardInitialized(). */
export const personalOnboarded = dashboardInitialized;

/** Personal welcome flows are independent of administrator setup and isolated per account. */
export function personalOnboardingComplete(userId = 'owner'): boolean {
 return !!db.prepare("SELECT 1 FROM users WHERE id=? AND json_extract(meta,'$.onboardingComplete')=1").get(userId);
}

export function completePersonalOnboarding(userId = 'owner'): boolean {
 const result = db.prepare(`UPDATE users SET meta=json_set(meta,'$.onboardingComplete',json('true'))
  WHERE id=? AND status='active' AND coalesce(json_extract(meta,'$.onboardingComplete'),0)<>1`).run(userId);
 return result.changes === 1;
}

export const isTeamMode = () => IS_TEAM;

// Cache statements only. Access decisions must always see the current memberships.
let membershipQuery: ReturnType<typeof db.prepare> | undefined;
let managerQuery: ReturnType<typeof db.prepare> | undefined;
let writeQuery: ReturnType<typeof db.prepare> | undefined;
let accessQuery: ReturnType<typeof db.prepare> | undefined;
export function spacesForUser(userId: string, role: string): string[] {
 const r = normalizeRole(role);
 if (r === 'owner' || r === 'admin') {
  return ((managerQuery ??= db.prepare('SELECT id FROM spaces ORDER BY position, created')).all() as any[]).map(s => String(s.id));
 }
 return ((membershipQuery ??= db.prepare('SELECT space_id FROM space_members WHERE user_id=? ORDER BY space_id')).all(userId) as any[])
  .map(s => String(s.space_id));
}

export function getActor(req: any): Actor | null {
 return (req?.actor as Actor) || null;
}

export function setActor(req: any, actor: Actor | null): void {
 if (req) req.actor = actor;
}

function httpError(statusCode: number, message: string) {
 return Object.assign(new Error(message), {statusCode});
}

export function requireRole(req: any, roles: ActorRole[]): Actor {
 const actor = getActor(req);
 if (!actor) throw httpError(401, '请先登录');
 if (!roles.includes(actor.role) || pluginAuthorize(actor, 'role.check', {roles}) === false) {
  throw httpError(403, '权限不足：当前账号无权执行此操作');
 }
 return actor;
}

/** Changes to the account that speaks for the owner affect the entire instance. */
export function requireFullOwner(req: unknown): Actor {
 const actor = requireRole(req,['owner']);
 const spaces = new Set(writableSpaces(actor));
 if (!actor.isOwner || db.prepare('SELECT id FROM spaces').all().some(row => !spaces.has(String(row.id)))) {
  throw httpError(403,'需要拥有全部工作空间权限的所有者');
 }
 return actor;
}

/** Plugins may narrow assigned permissions. Both list and record reads use the same scope. */
export function readableSpaces(actor: Actor): string[] {
 return actor.spaces.filter(spaceId => pluginAuthorize(actor, 'space.read', {spaceId}) !== false);
}

export function writableSpaces(actor: Actor): string[] {
 if (actor.role === 'guest') return [];
 const ids = readableSpaces(actor).filter(spaceId => pluginAuthorize(actor, 'space.write', {spaceId}) !== false);
 if (actor.role === 'owner' || actor.role === 'admin') return ids;
 const rows = (writeQuery ??= db.prepare("SELECT space_id FROM space_members WHERE user_id=? AND role IN ('member','admin')")).all(actor.userId);
 const writable = new Set(rows.map(r => r.space_id));
 return ids.filter(id => writable.has(id));
}

export function requireSpaceAccess(req: any, spaceId: string, level: 'read' | 'write' = 'read'): Actor {
 const actor = getActor(req);
 if (!actor) throw httpError(401, '请先登录');
 const id = String(spaceId || '').trim();
 if (!id) throw httpError(400, '缺少空间标识');
 const manager = actor.role === 'owner' || actor.role === 'admin';
 if (!actor.spaces.includes(id) || pluginAuthorize(actor, 'space.read', {spaceId: id}) === false) {
  throw httpError(403, '无权访问该空间');
 }
 if (level === 'write') {
  if (actor.role === 'guest') {
   throw httpError(403, '访客账号仅限只读访问');
  }
  if (pluginAuthorize(actor, 'space.write', {spaceId: id}) === false) throw httpError(403, '无权写入该空间');
  if (!manager && !(accessQuery ??= db.prepare("SELECT 1 FROM space_members WHERE space_id=? AND user_id=? AND role IN ('member','admin')")).get(id, actor.userId)) {
   throw httpError(403, '当前空间仅授予只读权限');
  }
 }
 return actor;
}

/** Visible tasks for lists, attachments and individual reads. Only the user who owns a Web
 * conversation can see it among ordinary members. Shared group activity stays space-scoped. */
export function taskVisibility(actor: Actor, alias = 'tasks', spaceId?: string): {sql: string; params: string[]} {
 const spaces = spaceId === undefined ? readableSpaces(actor)
  : actor.spaces.includes(spaceId) && pluginAuthorize(actor,'space.read',{spaceId})!==false ? [spaceId] : [];
 if (!spaces.length) return {sql: '0', params: []};
 // State hooks may receive a narrowed actor, including a restricted owner.
 if (actor.isOwner && spaceId===undefined) {
  const allowed = new Set(spaces);
  if (db.prepare('SELECT id FROM spaces').all().every(s => allowed.has(String(s.id)))) return {sql:'1', params:[]};
 }
 const spaceScope = `${alias}.space_id IN (${spaces.map(() => '?').join(',')})`;
 if (actor.isOwner) return {sql: spaceScope, params: spaces};
 const o = `${alias}.origin`;
 // The task API carries the full prompt and events. Peers use only the chat projection.
 const scope = `${spaceScope}
  AND (coalesce(json_extract(${o},'$.sharedThread'),0)=0 OR (${sharedTurn(alias)} AND ${sharedDataAllowed(alias)}))
  AND json_extract(${o},'$.connectionGrantId') IS NULL
  AND json_extract(${o},'$.ownerAnswerId') IS NULL
  AND coalesce(json_extract(${o},'$.answeredByOwner'),0)=0`;
 if (actor.role === 'admin') {
  const sql = `(${scope} AND coalesce(json_extract(${o}, '$.webThread'),'') <> 'main'
   AND ((coalesce(json_extract(${o}, '$.platform'),'') <> 'web' AND json_extract(${o}, '$.webThread') IS NULL)
    OR json_extract(${o}, '$.userId')=?)
   AND COALESCE(json_extract(${o}, '$.ownerDM'), 0)=0
   AND COALESCE(json_extract(${o}, '$.privateOnly'), 0)=0
   AND COALESCE(json_extract(${o}, '$.isPrivate'), 0)=0)`;
  return {sql, params: [...spaces, actor.userId]};
 }
 const sql = `(${scope}
  AND COALESCE(json_extract(${o}, '$.webThread'), '') <> 'main'
  AND (
   (json_extract(${o}, '$.platform')='web' AND json_extract(${o}, '$.userId')=?)
   OR (
    json_extract(${o}, '$.chatId') IS NOT NULL
    AND json_extract(${o}, '$.webThread') IS NULL
    AND COALESCE(json_extract(${o}, '$.isPrivate'), 0)=0
    AND COALESCE(json_extract(${o}, '$.ownerDM'), 0)=0
    AND COALESCE(json_extract(${o}, '$.privateOnly'), 0)=0
    AND ${alias}.space_id NOT IN ('private','guest')
    AND NOT EXISTS (SELECT 1 FROM json_each(${alias}.taint) WHERE value NOT IN (${alias}.space_id,'shared'))
   )
  ))`;
 return {sql, params: [...spaces, actor.userId]};
}

export function requireTaskAccess(req: any, task: {id: string; space_id: string; origin: string}, level: 'read' | 'write' = 'read') {
 const actor = requireSpaceAccess(req, task.space_id, level);
 if (actor.isOwner) return actor;
 const origin = JSON.parse(task.origin);
 if ((actor.role !== 'admin' || origin.sharedThread) && level === 'write' && (origin.platform !== 'web' || origin.userId !== actor.userId)) {
  throw httpError(403, '只能操作自己的任务');
 }
 const visible = taskVisibility(actor);
 if (!db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${visible.sql}`).get(task.id, ...visible.params)) {
  throw httpError(403, '无权访问该任务');
 }
 return actor;
}
