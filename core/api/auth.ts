// Single admin account: password (scrypt) + TOTP, with one-time recovery codes. Sessions are opaque cookies stored hashed.
import {setWho} from '../observe.ts';
import {randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import {existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, seal, unseal, hash, event, credential, saveCredential} from '../store.ts';
import {AGENT, OWNER, TZ} from '../profile.mjs';

const SESSION_HOURS = 12;
const secure = process.env.HERALD_HTTPS === '1';

// Setup in progress (between showing the TOTP QR code and the first valid code), keyed by a setup cookie.
const pending = new Map<string, {username: string, password: string, secret: string, expires: number}>();

function digest(password: string) {
 const salt = randomBytes(16).toString('hex');
 return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

function check(password: string, stored: string) {
 const [salt, h] = stored.split(':');
 return timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(h, 'hex'));
}

function otp(secret: string, label: string) {
 return new OTPAuth.TOTP({issuer: AGENT, label, algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret)});
}

export function authenticated(req: any) {
 const token = req.cookies?.herald;
 const ok = !!token && !!db.prepare('SELECT token FROM sessions WHERE token=? AND expires>?').get(hash(token), Date.now());
 if (ok) setWho(req, 'owner');
 return ok;
}

export function startSession(reply: any) {
 db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
 const token = randomBytes(32).toString('base64url');
 db.prepare('INSERT INTO sessions VALUES(?,?)').run(hash(token), Date.now() + SESSION_HOURS * 60 * 60e3);
 reply.setCookie('herald', token, {path: '/', httpOnly: true, sameSite: 'strict', secure, maxAge: SESSION_HOURS * 3600});
}

const initialized = () => !!db.prepare('SELECT id FROM admin').get();
// First run: whoever reaches the page first must not become the admin. Until there is one, a one-time setup token is
// written to <data>/control/setup-token (root only) and printed to the service log; the setup form asks for it.
const SETUP_TOKEN = join(root, 'control', 'setup-token');
function setupToken(): string {
 if (initialized()) { try { unlinkSync(SETUP_TOKEN); } catch {} return ''; }
 if (existsSync(SETUP_TOKEN)) return readFileSync(SETUP_TOKEN, 'utf8').trim();
 const t = randomBytes(18).toString('base64url');
 mkdirSync(join(root, 'control'), {recursive: true, mode: 0o700});
 writeFileSync(SETUP_TOKEN, t + '\n', {mode: 0o600});
 return t;
}
const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function authRoutes(app: any) {
 const first = setupToken();
 if (first) console.log(`[setup] 管理员还没有初始化。初始化令牌：${first}（也在 ${SETUP_TOKEN}）`);
 app.get('/api/auth/status', async (req: any) => {
  const f = credential('private', 'feishu_login'), ok = authenticated(req);
  // The login page only needs to know whether to offer Feishu; the binding is for a signed-in session.
  return {initialized: initialized(), authenticated: ok, feishu: !!f?.appId, agent: AGENT, owner: OWNER, timeZone: TZ,
   ...(ok ? {feishuLogin: {configured: !!(f?.appId && f?.appSecret), owner: f?.ownerOpenId ? String(f.ownerName || '已绑定') : null}} : {})};
 });

 // Forget the owner's Feishu account; Feishu sign-in then refuses everyone until bound again.
 app.post('/api/auth/feishu/unbind', async (req: any, reply: any) => {
  if (!authenticated(req)) return reply.code(401).send({error: '请先登录'});
  const f = credential('private', 'feishu_login');
  if (f?.ownerOpenId) { const {ownerOpenId, ownerName, ...rest} = f; saveCredential('private', 'feishu_login', rest); event('auth', `看板飞书登录已解除绑定：${ownerName || ''}`); }
  return {ok: true};
 });

 // Step 1: choose username and password; returns the TOTP secret as QR code.
 app.post('/api/auth/setup', {config: {rateLimit: {max: 6, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  if (initialized()) return reply.code(409).send({error: '管理员已初始化'});
  const {username, password, setupToken: given} = req.body || {};
  if (typeof given !== 'string' || !sameToken(given.trim(), setupToken())) {
   return reply.code(403).send({error: `初始化令牌不对：在服务器的 ${SETUP_TOKEN} 或服务日志里`});
  }
  const valid = typeof username === 'string' && username.length >= 1 && username.length <= 64
   && typeof password === 'string' && password.length >= 14 && password.length <= 256;
  if (!valid) return reply.code(400).send({error: '请输入用户名和至少 14 位密码'});
  for (const [id, p] of pending) if (p.expires < Date.now()) pending.delete(id);
  const secret = new OTPAuth.Secret({size: 20}).base32;
  const id = randomBytes(24).toString('base64url');
  pending.set(id, {username, password: digest(password), secret, expires: Date.now() + 10 * 60000});
  reply.setCookie('herald_setup', id, {path: '/api/auth', httpOnly: true, sameSite: 'strict', secure, maxAge: 600});
  return {qr: await QRCode.toDataURL(otp(secret, username).toString()), secret};
 });

 // Step 2: confirm with a TOTP code; creates the admin and returns the recovery codes once.
 app.post('/api/auth/setup/finish', {config: {rateLimit: {max: 8, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  const id = req.cookies?.herald_setup;
  const p = id ? pending.get(id) : undefined;
  if (initialized() || !p || p.expires < Date.now()) return reply.code(400).send({error: '初始化已失效，请重新开始'});
  const delta = otp(p.secret, p.username).validate({token: String(req.body?.code || ''), window: 1});
  if (delta === null) return reply.code(400).send({error: '动态验证码不正确'});
  const recovery = Array.from({length: 10}, () => randomBytes(8).toString('hex'));
  db.prepare('INSERT INTO admin VALUES(1,?,?,?,?,?)')
   .run(p.username, p.password, seal(p.secret), Math.floor(Date.now() / 30000) + delta, JSON.stringify(recovery.map(hash)));
  pending.clear();
  setupToken();   // removes the token file now that there is an admin
  reply.clearCookie('herald_setup', {path: '/api/auth'});
  startSession(reply);
  event('auth', '管理员初始化完成');
  return {recovery};
 });

 // Login: password plus either a fresh TOTP code (no replay of an already used time step) or an unused recovery code.
 app.post('/api/auth/login', {config: {rateLimit: {max: 6, timeWindow: '5 minutes'}}}, async (req: any, reply: any) => {
  const admin: any = db.prepare('SELECT * FROM admin').get();
  const {username, password, code} = req.body || {};
  const passwordOk = !!admin && typeof password === 'string' && password.length <= 256
   && username === admin.username && check(password, admin.password);
  if (!passwordOk) return reply.code(401).send({error: '账号、密码或验证码不正确'});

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
  startSession(reply);
  return {ok: true};
 });

 app.post('/api/auth/logout', async (req: any, reply: any) => {
  db.prepare('DELETE FROM sessions WHERE token=?').run(hash(req.cookies?.herald || ''));
  reply.clearCookie('herald', {path: '/'});
  return {ok: true};
 });
}
