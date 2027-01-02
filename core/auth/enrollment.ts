// A browser callback may stage an identity. Only a POST presenting a second, local credential can create an account.
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {db, event, hash, now, root} from '../store.ts';
import {fail} from '../extension-loader.ts';
import {OWNER} from '../profile.mjs';
import {dashboardInitialized} from './guard.ts';
import {enrollmentProviders, redeemInvitation, type Binding} from './invitations.ts';

export const SETUP_TOKEN = join(root, 'control', 'setup-token');
export function setupToken() {
 if (dashboardInitialized()) {
  try { unlinkSync(SETUP_TOKEN); } catch {}
  return '';
 }
 if (!existsSync(SETUP_TOKEN)) {
  writeFileSync(SETUP_TOKEN, randomBytes(18).toString('base64url') + '\n', {mode: 0o600, flag: 'wx'});
 }
 return readFileSync(SETUP_TOKEN, 'utf8').trim();
}

export function validSetupToken(value: unknown) {
 if (typeof value !== 'string' || !value.trim()) return false;
 const given = Buffer.from(value.trim());
 const token = Buffer.from(setupToken());
 return given.length === token.length && timingSafeEqual(given, token);
}

export function atomicEnrollment<T>(fn: () => T): T {
 db.exec('BEGIN IMMEDIATE');
 try {
  const value = fn();
  db.exec('COMMIT');
  return value;
 } catch (error) {
  db.exec('ROLLBACK');
  throw error;
 }
}

type Claim = {binding: Binding; kind: 'owner' | 'invite'; expires: number};
const claims = new Map<string, Claim>();
const COOKIE = 'herald_claim';
const COOKIE_PATH = '/api/auth';
const TTL = 5 * 60;

function capability(provider: string) {
 const p = enrollmentProviders().find(item => item.id === provider);
 if (p?.ownerClaim) return {provider, label: p.label, kind: 'owner' as const};
 if (p?.teamInvite) return {provider, label: p.label, kind: 'invite' as const};
}

function requireUnbound(binding: Binding) {
 if (db.prepare('SELECT 1 FROM user_identities WHERE provider=? AND tenant=? AND external_id=?').get(...binding)) {
  throw fail('此登录身份已有绑定，请直接登录', 409);
 }
}

export function prepareIdentityClaim(reply: FastifyReply, binding: Binding) {
 const option = capability(binding[0]);
 if (!option) throw fail('该登录方式未开放认领', 403);
 requireUnbound(binding);
 for (const [key, claim] of claims) if (claim.expires <= Date.now()) claims.delete(key);
 if (claims.size >= 1024) throw fail('待确认的登录过多，请稍后重试', 429);
 const ticket = randomBytes(32).toString('base64url');
 claims.set(hash(ticket), {binding, kind: option.kind, expires: Date.now() + TTL * 1000});
 reply.setCookie(COOKIE, ticket, {path: COOKIE_PATH, httpOnly: true, sameSite: 'lax', secure: process.env.HERALD_HTTPS === '1', maxAge: TTL});
}

function stagedClaim(req: FastifyRequest) {
 const ticket = req.cookies?.[COOKIE];
 const claim = ticket && claims.get(hash(ticket));
 return claim && claim.expires > Date.now() ? claim : undefined;
}

export function pendingClaim(req: FastifyRequest) {
 const claim = stagedClaim(req);
 if (!claim) return;
 const option = capability(claim.binding[0]);
 if (option?.kind === claim.kind) return option;
}

export function cancelClaim(reply: FastifyReply) {
 const ticket = reply.request.cookies?.[COOKIE];
 if (!ticket) return;
 claims.delete(hash(ticket));
 reply.clearCookie(COOKIE, {path: COOKIE_PATH});
}

export function consumeClaim(reply: FastifyReply, token: unknown, direct?: Pick<Claim, 'binding' | 'kind'>) {
 if (reply.request.method !== 'POST') throw fail('请通过 POST 确认认领', 405);
 const claim = direct ?? stagedClaim(reply.request);
 if (!claim) throw fail('登录确认已失效，请重新登录', 403);
 const {binding, kind} = claim;
 if (kind === 'owner' && dashboardInitialized()) throw fail('管理员已初始化', 409);
 if (capability(binding[0])?.kind !== kind) throw fail('该登录方式未开放认领', 403);
 if (typeof token !== 'string' || !token.trim()) throw fail('请输入有效的认领凭据', 403);
 const userId = atomicEnrollment(() => {
  requireUnbound(binding);
  const ts = now();
  let id: string;
  if (kind === 'owner') {
   if (!validSetupToken(token)) throw fail('初始化令牌无效', 403);
   db.prepare("INSERT INTO admin VALUES(1,'owner','sso-only','',-1,'[]')").run();
   db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES('owner',?,'owner',?,?)").run(OWNER || 'owner', ts, ts);
   id = 'owner';
  } else {
   id = redeemInvitation(token.trim(), binding);
  }
  db.prepare('INSERT INTO user_identities(provider,tenant,external_id,user_id,created) VALUES(?,?,?,?,?)').run(...binding, id, ts);
  return id;
 });
 if (kind === 'owner') setupToken();
 cancelClaim(reply);
 event('auth', kind === 'owner' ? `管理员通过 ${binding[0]} 完成初始化` : `${userId} 通过 ${binding[0]} 加入团队`);
 return {binding, userId};
}
