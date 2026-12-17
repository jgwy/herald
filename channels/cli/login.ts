// Feishu login (OAuth web flow): dashboard sign-in, binding the owner, and CLI sign-in with the owner's approval of a
// new friend. Part of the CLI server (server.ts).
import {randomBytes} from 'node:crypto';
import {db, now, event, credential, saveCredential, setSetting} from '../../core/store.ts';
import {startSession, authenticated} from '../../core/api/auth.ts';
import {notifyOwner} from '../../core/conversation/collab.ts';
import {AGENT} from '../../core/profile.mjs';
import {fail, issueKey, perMinute, publicUrl} from './accounts.ts';
/** How long a sign-in link (OAuth state, CLI login code) stays valid. */
const LOGIN_TTL_MS = 10 * 60000;
const FEISHU_TIMEOUT_MS = 15000;
type Pending = {purpose: 'dashboard' | 'bind' | 'cli', code?: string, expires: number};
type CliLogin = {status: 'pending' | 'done' | 'waiting' | 'denied', key?: string, name?: string, message?: string, expires: number};
const states = new Map<string, Pending>();
const cliLogins = new Map<string, CliLogin>();
const sweep = () => {
 const t = Date.now();
 for (const [k, v] of states) if (v.expires < t) states.delete(k);
 for (const [k, v] of cliLogins) if (v.expires < t) cliLogins.delete(k);
};

const loginApp = () => {
 const c = credential('private', 'feishu_login');
 return c?.appId && c?.appSecret ? c : null;
};
const redirectUri = () => publicUrl() + '/api/auth/feishu/callback';

async function feishuUser(code: string) {
 const c = loginApp()!;
 const tok: any = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
  method: 'POST',
  headers: {'content-type': 'application/json; charset=utf-8'},
  body: JSON.stringify({grant_type: 'authorization_code', client_id: c.appId, client_secret: c.appSecret, code, redirect_uri: redirectUri()}),
  signal: AbortSignal.timeout(FEISHU_TIMEOUT_MS),
 }).then(r => r.json());
 if (!tok?.access_token) throw new Error(`飞书换取凭证失败（${tok?.code ?? '?'} ${tok?.error_description || tok?.msg || ''}）`);
 const info: any = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
  headers: {authorization: `Bearer ${tok.access_token}`},
  signal: AbortSignal.timeout(FEISHU_TIMEOUT_MS),
 }).then(r => r.json());
 if (info?.code !== 0 || !info.data?.open_id) throw new Error(`读取飞书用户信息失败（${info?.code ?? '?'}）`);
 const d = info.data;
 return {openId: String(d.open_id), name: String(d.name || d.en_name || '飞书用户'), tenant: String(d.tenant_key || '')};
}

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${AGENT}</title>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:420px;margin:15vh auto;padding:0 16px;color:#222"><h2>${title}</h2><p style="line-height:1.6">${body}</p></body>`;
const esc = (s: string) => s.replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]!));

/** The owner's notice when a stranger's Feishu login creates a pending CLI account. */
const approvalNotice = (name: string, id: string) => `${AGENT}：${name} 用飞书登录了 ${AGENT} 命令行，正在等你批准。`
 + `\n批准为访客（只能提问）：herald admin approve ${id}`
 + `\n批准为朋友（大部分功能）：herald admin approve ${id} --role friend`
 + `\n拒绝：herald admin revoke ${id}`;

/** Feishu login for the dashboard, binding the owner, and CLI sign-in. */
export function loginRoutes(app: any) {
 app.get('/api/auth/feishu/start', perMinute(20), async (req: any, reply: any) => {
  const c = loginApp();
  if (!c) return reply.code(409).type('text/html').send(page('Feishu sign-in is not configured', 'Please sign in another way.'));
  sweep();
  const purpose = String(req.query?.purpose || 'dashboard') as Pending['purpose'];
  if (!['dashboard', 'bind', 'cli'].includes(purpose)) return reply.code(400).send({error: 'Invalid sign-in purpose'});
  // Binding the owner's Feishu account needs an existing dashboard session (a typed/same-site navigation carries it).
  if (purpose === 'bind' && !authenticated(req)) {
   return reply.code(401).type('text/html').send(page('需要先登录看板', `请先用密码登录 ${AGENT} 看板，再打开这个链接绑定飞书。`));
  }
  const code = String(req.query?.code || '');
  if (purpose === 'cli' && !cliLogins.has(code)) {
   return reply.code(400).type('text/html').send(page('Sign-in link expired', 'Run herald login again in your terminal.'));
  }
  const state = randomBytes(18).toString('base64url');
  states.set(state, {purpose, code: purpose === 'cli' ? code : undefined, expires: Date.now() + LOGIN_TTL_MS});
  const u = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
  u.searchParams.set('client_id', c.appId);
  u.searchParams.set('redirect_uri', redirectUri());
  u.searchParams.set('state', state);
  return reply.redirect(u.toString());
 });

 app.get('/api/auth/feishu/callback', perMinute(20), async (req: any, reply: any) => {
  const st = states.get(String(req.query?.state || ''));
  states.delete(String(req.query?.state || ''));
  const html = (t: string, b: string, code = 200) => reply.code(code).type('text/html').send(page(t, b));
  if (!st || st.expires < Date.now()) return html('Sign-in expired', 'Please start again.', 400);
  if (!req.query?.code) return html('Cancelled', 'Feishu returned no authorization.', 400);
  let user;
  try {
   user = await feishuUser(String(req.query.code));
  } catch (e: any) {
   event('auth', String(e.message).slice(0, 300));
   return html('Feishu sign-in failed', esc(e.message), 502);
  }
  const c = loginApp()!;
  const isOwner = !!c.ownerOpenId && user.openId === c.ownerOpenId;

  if (st.purpose === 'bind') {
   saveCredential('private', 'feishu_login', {...c, ownerOpenId: user.openId, ownerName: user.name});
   event('auth', `看板飞书登录已绑定：${user.name}`);
   return html('绑定完成', `以后用飞书（${esc(user.name)}）登录 ${AGENT} 看板。<a href="/">进入看板</a>`);
  }
  if (st.purpose === 'dashboard') {
   if (!isOwner) {
    setSetting('feishuLoginAttempt', {openId: user.openId, name: user.name, tenant: user.tenant, at: now()});
    event('auth', `飞书登录被拒绝：${user.name}（未绑定为本人）`);
    const why = c.ownerOpenId ? `这个飞书账号不是 ${AGENT} 的主人` : '飞书登录还没绑定本人账号，请先用密码登录后绑定';
    return reply.redirect('/?login_error=' + encodeURIComponent(why));
   }
   startSession(reply);
   event('auth', '飞书登录看板');
   return reply.redirect('/');
  }
  // CLI login: the owner gets a key at once; a friend gets one once approved.
  const login = cliLogins.get(st.code!);
  if (!login) return html('Sign-in link expired', 'Run herald login again in your terminal.', 400);
  let u: any = isOwner
   ? db.prepare("SELECT * FROM cli_users WHERE id='owner'").get()
   : db.prepare('SELECT * FROM cli_users WHERE open_id=?').get(user.openId);
  if (!u) {
   const id = 'u' + randomBytes(4).toString('hex');
   // Self sign-ups start as visitors; the owner decides on approval whether they become friends.
   db.prepare("INSERT INTO cli_users(id,name,role,status,open_id,daily,created) VALUES(?,?,'visitor','pending',?,20,?)")
    .run(id, user.name.slice(0, 60), user.openId, now());
   u = db.prepare('SELECT * FROM cli_users WHERE id=?').get(id);
   event('auth', `新的命令行用户等待批准：${user.name}（${id}）`);
   notifyOwner(approvalNotice(user.name, id));
  }
  if (u.status === 'active') {
   Object.assign(login, {status: 'done', key: issueKey(u.id, 'feishu-login'), name: u.name});
   return html('Signed in', `${esc(u.name)}, you can return to your terminal.`);
  }
  if (u.status === 'pending') {
   Object.assign(login, {status: 'waiting', name: u.name, message: 'Request sent; once the owner approves it, run herald login again.'});
   return html('Awaiting approval', 'The owner has been notified. After approval, run <code>herald login</code> again.');
  }
  Object.assign(login, {status: 'denied', message: 'Your account is disabled'});
  return html('Account disabled', 'Contact the owner if you have questions.', 403);
 });

 app.post('/api/cli/login/start', perMinute(10), async () => {
  if (!loginApp()) throw fail('Feishu sign-in is not configured on the server; ask the owner for a key: herald login --key <key>', 409);
  sweep();
  const code = randomBytes(12).toString('base64url');
  cliLogins.set(code, {status: 'pending', expires: Date.now() + LOGIN_TTL_MS});
  return {code, url: `${publicUrl()}/api/auth/feishu/start?purpose=cli&code=${code}`};
 });
 app.get('/api/cli/login/poll', perMinute(120), async (req: any) => {
  const l = cliLogins.get(String(req.query?.code || ''));
  if (!l) return {status: 'expired'};
  if (l.status !== 'pending') cliLogins.delete(String(req.query.code));
  return {status: l.status, key: l.key, name: l.name, message: l.message};
 });
}
