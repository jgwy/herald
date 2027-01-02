// Multi-user / team admin account management (password hashed via async scrypt, spaces via space_members).
import {randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {db, event, now} from '../store.ts';
import {requireRole, readableSpaces, normalizeRole, type Actor, type ActorRole} from '../auth/guard.ts';
import {digest} from './auth.ts';
import {invitationSummary, issueInvitation} from '../auth/invitations.ts';

const ROLE_SCHEMA = z.enum(['owner', 'admin', 'member', 'guest']);
const STATUS_SCHEMA = z.enum(['active', 'disabled']);
const SPACE_ROLE_SCHEMA = z.enum(['admin', 'member', 'viewer', 'guest']).default('member');

function fail(message: string, statusCode = 400) {
 return Object.assign(new Error(message), {statusCode});
}

function publicUser(row: any) {
 const spaces = db.prepare('SELECT space_id AS spaceId, role FROM space_members WHERE user_id=? ORDER BY space_id')
  .all(row.id) as {spaceId: string; role: string}[];
 return {
  id: String(row.id),
  username: row.username ? String(row.username) : null,
  displayName: String(row.display_name || ''),
  role: normalizeRole(row.role),
  status: String(row.status || 'active'),
  hasPassword: Boolean(row.password_hash && row.password_hash !== 'sso-only'),
  hasTotp: Boolean(row.totp_secret),
  spaces,
  created: String(row.created || ''),
  updated: String(row.updated || ''),
 };
}

function assertSpacesExist(spaceIds: string[]) {
 if (!spaceIds.length) return;
 const existing = new Set((db.prepare('SELECT id FROM spaces').all() as any[]).map(s => String(s.id)));
 for (const id of spaceIds) {
  if (!existing.has(id)) throw fail(`空间不存在：${id}`, 404);
 }
}

function assertCanAssignRole(actorRole: ActorRole, targetRole: ActorRole) {
 if (targetRole === 'owner' && actorRole !== 'owner') {
  throw fail('只有 owner 可以创建或授予 owner 角色', 403);
 }
}

function requireUserAdmin(req: any): Actor {
 const actor = requireRole(req, ['owner', 'admin']);
 if (!actor.isOwner && readableSpaces(actor).length < actor.spaces.length) {
  throw fail('当前管理员权限受限，无法管理全局用户', 403);
 }
 return actor;
}

export async function usersRoutes(app: FastifyInstance) {
 app.get('/api/users', async (req: any) => {
  requireUserAdmin(req);
  const rows = db.prepare('SELECT id, username, display_name, role, status, password_hash, totp_secret, created, updated FROM users ORDER BY created ASC').all() as any[];
  return {users: rows.map(publicUser), ...invitationSummary()};
 });

 app.post('/api/users/invitations', async (req, reply) => {
  const result = issueInvitation(requireUserAdmin(req), req.body);
  return reply.header('Cache-Control', 'no-store').code(201).send(result);
 });

 app.delete<{Params: {id: string}}>('/api/users/invitations/:id', async req => {
  const actor = requireUserAdmin(req);
  const result = db.prepare('DELETE FROM team_invitations WHERE id=?').run(req.params.id);
  if (result.changes) event('auth', `${actor.userId} 撤销了团队邀请`);
  return {ok: true};
 });

 app.post('/api/users', async (req: any, reply: any) => {
  const actor = requireUserAdmin(req);
  const p = z.object({
   username: z.string().trim().min(1).max(64),
   displayName: z.string().trim().min(1).max(80).optional(),
   role: ROLE_SCHEMA.default('member'),
   status: STATUS_SCHEMA.default('active'),
   password: z.string().min(14).max(256).optional(),
   spaces: z.array(z.union([
    z.string().trim().min(1),
    z.object({spaceId: z.string().trim().min(1), role: SPACE_ROLE_SCHEMA}),
   ])).optional(),
  }).parse(req.body || {});

  assertCanAssignRole(actor.role, p.role);
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(p.username)) {
   throw fail('用户名已存在', 409);
  }
  const spaceEntries = (p.spaces || []).map(item =>
   typeof item === 'string' ? {spaceId: item, role: 'member' as const} : item
  );
  assertSpacesExist(spaceEntries.map(s => s.spaceId));

  const id = 'u-' + randomUUID().slice(0, 12);
  const ts = now();
  const passwordHash = p.password ? await digest(p.password) : null;
  db.exec('BEGIN IMMEDIATE');
  try {
   db.prepare(
    `INSERT INTO users(id, username, display_name, role, status, password_hash, totp_secret, last_counter, recovery, meta, created, updated)
     VALUES(?, ?, ?, ?, ?, ?, NULL, -1, '[]', '{}', ?, ?)`
   ).run(id, p.username, p.displayName || p.username, p.role, p.status, passwordHash, ts, ts);
   const insertMember = db.prepare('INSERT OR REPLACE INTO space_members(space_id, user_id, role, created) VALUES(?,?,?,?)');
   for (const entry of spaceEntries) {
    insertMember.run(entry.spaceId, id, entry.role, ts);
   }
   db.exec('COMMIT');
  } catch (e) {
   db.exec('ROLLBACK');
   throw e;
  }
  event('auth', `创建用户 ${p.username}（${p.role}）`);
  const created = db.prepare('SELECT id, username, display_name, role, status, password_hash, totp_secret, created, updated FROM users WHERE id=?').get(id);
  return reply.code(201).send({ok: true, user: publicUser(created)});
 });

 app.patch('/api/users/:id', async (req: any) => {
  const actor = requireUserAdmin(req);
  const id = String(req.params?.id || '').trim();
  const row: any = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!row) throw fail('用户不存在', 404);
  if ((row.role === 'owner' || (row.role === 'admin' && row.id !== actor.userId)) && actor.role !== 'owner') {
   throw fail('只有 owner 可以修改 owner 或其他 admin 账号', 403);
  }
  const p = z.object({
   displayName: z.string().trim().min(1).max(80).optional(),
   role: ROLE_SCHEMA.optional(),
   status: STATUS_SCHEMA.optional(),
   password: z.string().min(14).max(256).optional(),
  }).parse(req.body || {});

  if (p.role) assertCanAssignRole(actor.role, p.role);
  if (id === 'owner' && p.role && p.role !== 'owner') throw fail('不能降级主 owner 账号', 400);
  if (id === 'owner' && p.status && p.status !== 'active') throw fail('不能停用主 owner 账号', 400);
  if (p.password && (!row.username || (id === 'owner' && (!row.totp_secret || row.password_hash === 'sso-only')))) {
   throw fail('此账号仅支持外部登录，无法设置本地密码', 409);
  }

  const nextDisplay = p.displayName ?? row.display_name;
  const nextRole = p.role ?? row.role;
  const nextStatus = p.status ?? row.status;
  const nextHash = p.password ? await digest(p.password) : row.password_hash;
  db.prepare('UPDATE users SET display_name=?, role=?, status=?, password_hash=?, updated=? WHERE id=?')
   .run(nextDisplay, nextRole, nextStatus, nextHash, now(), id);
  if (id === 'owner' && p.password && nextHash) {
   db.prepare('UPDATE admin SET password=? WHERE id=1').run(nextHash);
  }
  const shouldRevoke = Boolean(p.password) || nextRole !== row.role || nextStatus !== row.status;
  if (shouldRevoke) {
   db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
   db.prepare('DELETE FROM team_invitations WHERE issuer=?').run(id);
  }
  event('auth', `更新用户 ${row.username || id}（${nextRole}/${nextStatus}）`);
  const updated = db.prepare('SELECT id, username, display_name, role, status, password_hash, totp_secret, created, updated FROM users WHERE id=?').get(id);
  return {ok: true, user: publicUser(updated)};
 });

 app.delete('/api/users/:id', async (req: any) => {
  const actor = requireUserAdmin(req);
  const id = String(req.params?.id || '').trim();
  if (id === 'owner') throw fail('不能删除主 owner 账号', 400);
  const row: any = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!row) throw fail('用户不存在', 404);
  if ((row.role === 'owner' || row.role === 'admin') && actor.role !== 'owner') {
   throw fail('只有 owner 可以删除 owner 或 admin 账号', 403);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
   db.prepare('DELETE FROM space_members WHERE user_id=?').run(id);
   db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
   db.prepare('DELETE FROM user_identities WHERE user_id=?').run(id);
   db.prepare('DELETE FROM team_invitations WHERE issuer=?').run(id);
   db.prepare('DELETE FROM users WHERE id=?').run(id);
   db.exec('COMMIT');
  } catch (e) {
   db.exec('ROLLBACK');
   throw e;
  }
  event('auth', `删除用户 ${row.username || id}`);
  return {ok: true};
 });

 app.put('/api/users/:id/spaces', async (req: any) => {
  const actor = requireUserAdmin(req);
  const id = String(req.params?.id || '').trim();
  const row: any = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!row) throw fail('用户不存在', 404);
  if ((row.role === 'owner' || (row.role === 'admin' && row.id !== actor.userId)) && actor.role !== 'owner') {
   throw fail('只有 owner 可以修改 owner 或其他 admin 空间权限', 403);
  }
  const p = z.object({
   spaces: z.array(z.union([
    z.string().trim().min(1),
    z.object({spaceId: z.string().trim().min(1), role: SPACE_ROLE_SCHEMA}),
   ])),
  }).parse(req.body || {});
  const entries = p.spaces.map(item =>
   typeof item === 'string' ? {spaceId: item, role: 'member' as const} : item
  );
  assertSpacesExist(entries.map(s => s.spaceId));
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
   db.prepare('DELETE FROM space_members WHERE user_id=?').run(id);
   const ins = db.prepare('INSERT INTO space_members(space_id, user_id, role, created) VALUES(?,?,?,?)');
   for (const e of entries) ins.run(e.spaceId, id, e.role, ts);
   db.exec('COMMIT');
  } catch (e) {
   db.exec('ROLLBACK');
   throw e;
  }
  const updated = db.prepare('SELECT id, username, display_name, role, status, password_hash, totp_secret, created, updated FROM users WHERE id=?').get(id);
  return {ok: true, user: publicUser(updated)};
 });
}
