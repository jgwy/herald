// Account auth: legacy single-admin (password + TOTP/recovery codes) and team-mode users. Sessions are opaque cookies stored hashed.
import {setWho} from '../observe.ts';
import {randomBytes, scrypt as scryptCb, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import * as OTPAuth from 'otpauth';
import {db, seal, unseal, hash, event, credential, saveCredential, now} from '../store.ts';
import {defaultLocale, getLocale, t, withLocale} from '../i18n/context.ts';
import {AGENT, OWNER, TZ, ORG, profile, ownerNameConfigured} from '../profile.mjs';
import {extensions} from '../extension-loader.ts';
import {extensionReady} from '../extension-start.ts';
import {publicAuthProviders} from '../extension-hooks.ts';
import {publicAvatarUrl} from './avatar.ts';
import {SETUP_TOKEN, setupToken, validSetupToken, atomicEnrollment, consumeClaim, pendingClaim, cancelClaim} from '../auth/enrollment.ts';
import {enrollmentProviders} from '../auth/invitations.ts';
import {actorForUserId} from '../auth/actor.ts';
import {dashboardInitialized as initialized, isTeamMode, readableSpaces, requireRole, setActor} from '../auth/guard.ts';

const scryptAsync = promisify(scryptCb);
const SESSION_HOURS = 12;
const secure = process.env.HERALD_HTTPS === '1';

// Setup in progress (between showing the TOTP QR code and the first valid code), keyed by a setup cookie.
const pending = new Map<string, {username: string, password: string, secret: string, expires: number, setupHash: string}>();

export async function digest(password: string): Promise<string> {
 const salt = randomBytes(16).toString('hex');
 const derived = (await scryptAsync(password, salt, 64)) as Buffer;
 return salt + ':' + derived.toString('hex');
}

export async function check(password: string, stored: string): Promise<boolean> {
 if (!stored || stored === 'sso-only' || !stored.includes(':')) return false;
 const [salt, h] = stored.split(':');
 if (!salt || !h) return false;
 const expected = Buffer.from(h, 'hex');
 const actual = (await scryptAsync(password, salt, 64)) as Buffer;
 if (actual.length !== expected.length) return false;
 return timingSafeEqual(actual, expected);
}

function otp(secret: string, label: string) {
 return new OTPAuth.TOTP({issuer: AGENT, label, algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret)});
}

function sessionTokenOf(req: any): string {
 return String(req.cookies?.herald || req.cookies?.herald || '');
}

let sessionQuery: ReturnType<typeof db.prepare> | undefined;
export function sessionUserId(req: any): string | null {
 const token = sessionTokenOf(req);
 if (!token) return null;
 const key = hash(token);
 const row = (sessionQuery ??= db.prepare('SELECT user_id, auth_provider FROM sessions WHERE token=? AND expires>?')).get(key, Date.now());
 if (!row) return null;
 if (row.auth_provider && !publicAuthProviders().some(p => p.id === row.auth_provider)) {
  db.prepare('DELETE FROM sessions WHERE token=?').run(key);
  return null;
 }
 return String(row.user_id || 'owner');
}

export function authenticated(req: any): boolean {
 const id = sessionUserId(req);
 if (!id) return false;
 const actor = actorForUserId(id);
 if (!actor) return false;
 setActor(req, actor);
 setWho(req, actor.isOwner ? 'owner' : `user:${actor.userId}`);
 return true;
}

export function startSession(reply: any, userId = 'owner', binding?: readonly [provider: string, tenant: string | null, subject: string | null]) {
 db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
 const token = randomBytes(32).toString('base64url');
 // Keep identity metadata on the session itself so logout and expiry remove it too.
 db.prepare('INSERT INTO sessions(token, expires, user_id, auth_provider, auth_tenant, auth_subject) VALUES(?,?,?,?,?,?)')
  .run(hash(token), Date.now() + SESSION_HOURS * 60 * 60e3, userId, ...(binding ?? [null, null, null]));
 const useLax = isTeamMode() || publicAuthProviders().length > 0 || !!credential('private', 'feishu_login')?.appId;
 reply.setCookie('herald', token, {path: '/', httpOnly: true, sameSite: useLax ? 'lax' : 'strict', secure, maxAge: SESSION_HOURS * 3600});
}

export async function authRoutes(app: any) {
 const first = setupToken();
 if (first) console.log(t('[setup] Read the setup token from {path} to initialize the owner.','[setup] 管理员还没有初始化。请从 {path} 读取初始化令牌。',{path:SETUP_TOKEN}));
 app.get('/api/auth/status', async (req: any,reply:any) => {
  const f = credential('private', 'feishu_login'), ok = authenticated(req);
  const locale=req.actor?.locale || getLocale();
  reply.header('Content-Language',locale);
  return withLocale(locale,()=>{
  const mode = isTeamMode() ? 'team' : 'personal';
  const providers = enrollmentProviders();
  const loginExtensions = extensions.filter(extensionReady).filter(ext =>
   ext.authProviders?.length ? providers.some(p => p.extension === ext.name) : ext.loginUi === true
  ).map(ext => ext.name);
  // The login page only needs to know whether to offer Feishu/providers; the binding is for a signed-in session.
  const passwordlessOwner = !!db.prepare("SELECT 1 FROM admin WHERE password='sso-only'").get();
  return {locale, defaultLocale, preference:req.actor?.locale ?? null,replyLocale:req.actor?.replyLocale ?? null,
   initialized: initialized(), authenticated: ok, avatarUrl: publicAvatarUrl(), passwordlessOwner,
   pendingClaim: ok ? undefined : pendingClaim(req), feishu: !!f?.appId, mode, providers, loginExtensions, agent: AGENT, owner: ownerNameConfigured ? OWNER : '', timeZone: TZ, orgName: ORG, tagline: String(profile.tagline || ''),
   ...(ok ? {
    actor: req.actor ? {userId: req.actor.userId, displayName: req.actor.displayName, role: req.actor.role, isOwner: req.actor.isOwner, spaces: readableSpaces(req.actor)} : null,
    feishuLogin: req.actor?.isOwner ? {configured: !!(f?.appId && f?.appSecret), owner: f?.ownerOpenId ? String(f.ownerName || t('Linked','已绑定')) : null} : undefined,
   } : {})};
  });
 });

 app.post('/api/auth/claim', {config: {rateLimit: {max: 6, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  const {userId, binding} = consumeClaim(reply, req.body?.token);
  startSession(reply, userId, binding);
  return {ok: true};
 });

 app.post('/api/auth/claim/cancel', async (_req: any, reply: any) => {
  cancelClaim(reply);
  return {ok: true};
 });

 // Forget the owner's Feishu account; Feishu sign-in then refuses everyone until bound again.
 app.post('/api/auth/feishu/unbind', async (req: any, reply: any) => {
  if (!authenticated(req)) return reply.code(401).send({error: '请先登录'});
  requireRole(req, ['owner']);
  const f = credential('private', 'feishu_login');
  if (f?.ownerOpenId) { const {ownerOpenId, ownerName, ...rest} = f; saveCredential('private', 'feishu_login', rest); event('auth', `看板飞书登录已解除绑定：${ownerName || ''}`); }
  return {ok: true};
 });

 // Step 1: choose username and password; returns the TOTP secret as QR code.
 app.post('/api/auth/setup', {config: {rateLimit: {max: 6, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  if (initialized()) return reply.code(409).send({error: '管理员已初始化'});
  const {username, password, setupToken: given} = req.body || {};
  if (!validSetupToken(given)) {
   return reply.code(403).send({error: `初始化令牌不对：在服务器的 ${SETUP_TOKEN}`});
  }
  const valid = typeof username === 'string' && username.length >= 1 && username.length <= 64
   && typeof password === 'string' && password.length >= 14 && password.length <= 256;
  if (!valid) return reply.code(400).send({error: '请输入用户名和至少 14 位密码'});
  for (const [id, p] of pending) if (p.expires < Date.now()) pending.delete(id);
  const secret = new OTPAuth.Secret({size: 20}).base32;
  const id = randomBytes(24).toString('base64url');
  pending.set(id, {username, password: await digest(password), secret, setupHash: hash(given.trim()), expires: Date.now() + 10 * 60000});
  reply.setCookie('herald_setup', id, {path: '/api/auth', httpOnly: true, sameSite: 'strict', secure, maxAge: 600});
  return {qr: await (await import('qrcode')).default.toDataURL(otp(secret, username).toString()), secret};
 });

 // Step 2: confirm with a TOTP code; creates the admin and returns the recovery codes once.
 app.post('/api/auth/setup/finish', {config: {rateLimit: {max: 8, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  const id = req.cookies?.herald_setup;
  const p = id ? pending.get(id) : undefined;
  if (initialized() || !p || p.expires < Date.now() || p.setupHash !== hash(setupToken())) return reply.code(400).send({error: '初始化已失效，请重新开始'});
  const delta = otp(p.secret, p.username).validate({token: String(req.body?.code || ''), window: 1});
  if (delta === null) return reply.code(400).send({error: '动态验证码不正确'});
  const recovery = Array.from({length: 10}, () => randomBytes(8).toString('hex'));
  const sealedSecret = seal(p.secret);
  const counter = Math.floor(Date.now() / 30000) + delta;
  const recoveryJson = JSON.stringify(recovery.map(hash));
  atomicEnrollment(() => {
   db.prepare('INSERT INTO admin VALUES(1,?,?,?,?,?)')
    .run(p.username, p.password, sealedSecret, counter, recoveryJson);
   const ts = now();
   db.prepare(`INSERT INTO users(id, username, display_name, role, status, password_hash, totp_secret, last_counter, recovery, meta, created, updated)
    VALUES('owner', ?, ?, 'owner', 'active', ?, ?, ?, ?, '{}', ?, ?)`)
    .run(p.username, OWNER || p.username, p.password, sealedSecret, counter, recoveryJson, ts, ts);
  });
  pending.clear();
  setupToken();   // removes the token file now that there is an admin
  reply.clearCookie('herald_setup', {path: '/api/auth'});
  startSession(reply, 'owner');
  event('auth', '管理员初始化完成');
  return {recovery};
 });

 // Login: password plus either a fresh TOTP code (no replay of an already used time step) or an unused recovery code.
 // In team mode (or when a non-owner user row matches), users created in `users` may also sign in.
 app.post('/api/auth/login', {config: {rateLimit: {max: 6, timeWindow: '5 minutes'}}}, async (req: any, reply: any) => {
  const admin: any = db.prepare('SELECT * FROM admin').get();
  const {username, password, code} = req.body || {};
  const validPass = typeof password === 'string' && password.length <= 256;
  const adminOk = !!admin && validPass && username === admin.username && await check(password, admin.password);
  if (adminOk) {
   const codes: string[] = JSON.parse(admin.recovery);
   const recoveryHash = hash(String(code));
   const recovered = codes.includes(recoveryHash);
   const delta = otp(unseal(admin.totp), admin.username).validate({token: String(code || ''), window: 1});
   const counter = Math.floor(Date.now() / 30000) + (delta ?? 0);
   if (!recovered && (delta === null || counter <= admin.last_counter)) {
    return reply.code(401).send({error: '账号、密码或验证码不正确，请使用新的验证码'});
   }
   if (recovered) {
    const left = codes.filter(x => x !== recoveryHash);
    db.prepare('UPDATE admin SET recovery=? WHERE id=1').run(JSON.stringify(left));
    event('auth', `已使用恢复码登录，剩余 ${left.length} 个`);
   } else db.prepare('UPDATE admin SET last_counter=? WHERE id=1').run(counter);
   startSession(reply, 'owner');
   return {ok: true};
  }
  const user: any = typeof username === 'string' && validPass
   ? db.prepare("SELECT * FROM users WHERE id<>'owner' AND username=? AND status='active'").get(username)
   : null;
  if (!user?.password_hash || !(await check(password, user.password_hash))) {
   return reply.code(401).send({error: '账号、密码或验证码不正确'});
  }
  if (user.totp_secret) {
   const codes: string[] = JSON.parse(user.recovery || '[]');
   const recoveryHash = hash(String(code));
   const recovered = codes.includes(recoveryHash);
   const delta = otp(unseal(user.totp_secret), user.username || user.id).validate({token: String(code || ''), window: 1});
   const counter = Math.floor(Date.now() / 30000) + (delta ?? 0);
   if (!recovered && (delta === null || counter <= Number(user.last_counter ?? -1))) {
    return reply.code(401).send({error: '账号、密码或验证码不正确，请使用新的验证码'});
   }
   if (recovered) {
    const left = codes.filter(x => x !== recoveryHash);
    db.prepare('UPDATE users SET recovery=?, updated=? WHERE id=?').run(JSON.stringify(left), now(), user.id);
   } else {
    db.prepare('UPDATE users SET last_counter=?, updated=? WHERE id=?').run(counter, now(), user.id);
   }
  }
  startSession(reply, String(user.id));
  return {ok: true};
 });

 app.post('/api/auth/logout', async (req: any, reply: any) => {
  const token = sessionTokenOf(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(hash(token));
  cancelClaim(reply);
  reply.clearCookie('herald', {path: '/'});
  reply.clearCookie('herald', {path: '/'});
  return {ok: true};
 });
}
