// Herald CLI over HTTPS (/api/cli/*) and Feishu login (dashboard + CLI).
// The owner and approved friends use the `herald` command with a key, obtained through Feishu login
// (a friend's first login waits for the owner's approval) or issued by the owner. Friends' requests run in the
// isolated "guest" scene (see guest.ts): one-shot, time-limited, own workspace; what else a friend may use comes from extensions.
//
// Entry points: cliRoutes(app) mounts every route (called from core/main.ts); issueKey, cliUser and ownerOnly are
// also handed to extensions' CLI routes. Sections below: keys and accounts, Feishu login, account, short requests,
// the requester's files, owner administration, installer and update check.
import {randomBytes, createHash} from 'node:crypto';
import {
 mkdirSync, writeFileSync, chownSync, readdirSync, statSync, realpathSync, createReadStream, existsSync,
 openSync, writeSync, closeSync, renameSync, rmSync,
} from 'node:fs';
import {dirname} from 'node:path';
import {join, resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {db, root, hash, now, event, credential, saveCredential, getSetting, setSetting, nextSpacePosition, sessionContainsTest} from '../../core/store.ts';
import {taskCreate, stopTask} from '../../core/tasks/scheduler.ts';
import {setCliAccountStatus} from '../../core/tasks/cli-account.ts';
import {startSession, authenticated} from '../../core/api/auth.ts';
import {ownerDestination, enqueue} from '../../core/conversation/collab.ts';
import {harnessOf, mainHarness} from '../../core/harness.ts';
import {AGENT, OWNER, profile, localTime, tzOffset, CLI_KEY_PREFIX} from '../../core/profile.mjs';
import {cliBusyText, cliPrompt, cliRedact, cliScripts, cliText, cliUserInfo, cliUserPatch, mountCliRoutes, uploadTargetHints, uploadTargetNames, uploadTargetOf} from '../../core/extensions.ts';
import {CLI_ROLES, tierOf} from '../../core/access/index.ts';
import {findCliAccount} from '../../core/access/who.ts';
import {announceRelease, siteRoutes} from './site.ts';
import {setWho} from '../../core/observe.ts';
import {listSecrets, removeSecret, saveSecret} from '../../core/broker/secrets.ts';

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
const publicUrl = () => String(getSetting('publicUrl', profile.publicUrl)).replace(/\/+$/, '');
/** Start of today in the configured time zone, as a UTC ISO string. */
const dayStart = () => {
 const u = new Date(localTime(new Date(), 10) + 'T00:00:00Z');
 return new Date(u.getTime() - tzOffset(u) * 60e3).toISOString();
};
const GB = 1024 ** 3, MB = 1024 ** 2;
/** uid/gid of the worker user inside task containers; files it must read or write are chowned to it. */
const WORKER_UID = 10001;
const chownToWorker = (p: string) => { try { chownSync(p, WORKER_UID, WORKER_UID); } catch {} };
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
/** Fastify route options: at most `max` calls a minute. */
const perMinute = (max: number) => ({config: {rateLimit: {max, timeWindow: '1 minute'}}});

// The guest scene and the owner's CLI account exist from the first start.
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created,position) VALUES('guest','访客（命令行）','guest',?,?)")
 .run(now(), nextSpacePosition());
db.prepare("INSERT OR IGNORE INTO cli_users(id,name,role,status,daily,created) VALUES('owner',?,'owner','active',1000,?)")
 .run(OWNER, now());

// ---------------------------------------------------------------------------------------------
// Keys and accounts
// ---------------------------------------------------------------------------------------------

export function issueKey(userId: string, label: string) {
 const key = CLI_KEY_PREFIX + randomBytes(24).toString('base64url');
 db.prepare('INSERT INTO cli_keys VALUES(?,?,?,?,?,NULL)').run(hash(key), userId, label.slice(0, 60), key.slice(CLI_KEY_PREFIX.length, CLI_KEY_PREFIX.length + 8), now());
 return key;
}

const VISITOR_API = /^\/api\/cli\/(me|client|ask|upload|tasks(\/[\w-]+(\/cancel)?)?)$/;
export function cliUser(req: any) {
 const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
 if (!/^[a-z]{2,8}_[A-Za-z0-9_-]{16,}$/.test(key)) throw fail('Not signed in: run herald login', 401);
 const row: any = db.prepare('SELECT u.*, k.hash khash, k.prefix keyPrefix FROM cli_keys k JOIN cli_users u ON u.id=k.user_id WHERE k.hash=?').get(hash(key));
 if (!row) throw fail('Invalid or revoked key; run herald login again', 401);
 setWho(req, 'cli:' + row.id);
 if (row.status !== 'active') {
  throw fail(row.status === 'pending' ? 'Your account is awaiting approval' : 'Your account is disabled', 403);
 }
 // Visitors reach only their questions (ask, status, cancel, attachments) and whoami; this covers extension routes too.
 const path = req.routeOptions?.url || String(req.url || '').split('?')[0];
 if (tierOf(row) === 'visitor' && !VISITOR_API.test(path)) {
  throw fail('Not available for visitor accounts: visitors can ask questions only (the owner can upgrade you to friend)', 403);
 }
 db.prepare('UPDATE cli_keys SET last_used=? WHERE hash=?').run(now(), row.khash);
 return row;
}
export const ownerOnly = (u: any) => { if (u.role !== 'owner') throw fail('Only the owner can use this command', 403); };

const workspaceRoot = (u: any) => u.role === 'owner'
 ? join(root, 'spaces', 'private', 'workspace')
 : join(root, 'spaces', 'guest', 'workspace', u.id);
function ensureWorkspace(u: any) {
 const dir = workspaceRoot(u);
 mkdirSync(dir, {recursive: true, mode: 0o770});
 chownToWorker(dir);
 return dir;
}
/** The owner's workspace as is; a friend's is created on first use. */
const ownWorkspace = (u: any) => u.role === 'owner' ? workspaceRoot(u) : ensureWorkspace(u);

const GUEST_CAP = 20 * GB;
// Visitors only attach files to questions: smaller per file and in total, and only under inbox/.
const VISITOR_CAP = GB, VISITOR_FILE_CAP = 50 * MB;
const capOf = (u: any) => tierOf(u) === 'visitor' ? VISITOR_CAP : GUEST_CAP;
// Friends keep only small files on the Herald server; big data (weights, datasets) belongs on their own SSH server,
// behind a direct link, or pushed to an extension's upload target.
const GUEST_FILE_CAP = 500 * MB;
const bigFileHint = () => [`Files over 500 MB (model weights, datasets) do not go to the ${AGENT} server. `
 + `Best: keep them on your own SSH server, or give ${AGENT} a direct download link.`, ...uploadTargetHints()].join(' ');
/** Disk usage of a directory in bytes (0 when du fails or times out). */
const duBytes = (dir: string, timeout = 30000) => new Promise<number>(res => {
 execFile('du', ['-sb', dir], {timeout}, (_e, out) => res(Number(String(out).split(/\s/)[0]) || 0));
});
/** A path inside the requester's workspace (created parents allowed); never the workspace itself or a dot-dir like .ssh. */
function inWorkspace(u: any, rel: string, mustExist = false): {base: string, abs: string, rel: string} {
 const base = ownWorkspace(u);
 const clean = String(rel || '').replace(/^\/?(workspace\/?)?/, '').replace(/\/+$/, '');
 const badPart = (p: string) => !p || p === '.' || p === '..' || p.startsWith('.');
 if (!clean || clean.split('/').some(badPart)) throw fail('Invalid path (no empty, .., or hidden components)', 400);
 const abs = resolve(base, clean);
 if (!abs.startsWith(base + '/')) throw fail('Path outside your workspace', 403);
 if (mustExist) {
  let real: string;
  try { real = realpathSync(abs); } catch { throw fail('File not found', 404); }
  if (!real.startsWith(realpathSync(base) + '/')) throw fail('Path outside your workspace', 403);
 }
 return {base, abs, rel: clean};
}
const sha256File = (p: string) => new Promise<string>((res, rej) => {
 const h = createHash('sha256');
 createReadStream(p).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej);
});
/** Chown `abs` and every parent up to and including `base` to the worker user. */
const chownUp = (base: string, abs: string) => {
 for (let p = abs; p.startsWith(base); p = dirname(p)) {
  chownToWorker(p);
  if (p === base) break;
 }
};

function notifyOwner(text: string) {
 const s = getSetting('supervisor');
 const c = s && credential(s.spaceId, s.kind);
 if (c?.enabled) enqueue(ownerDestination(s.spaceId, s.kind, c), text, {kind: 'notice'});
}

// CLI requests of one user: today's count (the daily limit) and those still queued or running (the parallel limit).
const requestsToday = (u: any): number => (db.prepare(
 "SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND created>=?",
).get(u.id, dayStart()) as any).n;
const requestsActive = (u: any): number => (db.prepare(
 "SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND status IN ('queued','running')",
).get(u.id) as any).n;
/** Requests a non-owner may have in progress at once. */
const maxActiveOf = (u: any) => tierOf(u) === 'visitor' ? 1 : 3;

function checkRequestLimits(u: any) {
 if (requestsToday(u) >= u.daily) throw fail(`Daily request limit reached (${u.daily})`, 429);
 const maxActive = maxActiveOf(u);
 if (u.role !== 'owner' && requestsActive(u) >= maxActive) {
  const plural = maxActive > 1;
  throw fail(`You already have ${maxActive} request${plural ? 's' : ''} in progress; wait for ${plural ? 'one' : 'it'} to finish`, 429);
 }
}

// ---------------------------------------------------------------------------------------------
// Feishu login (OAuth web flow) — dashboard sign-in, owner binding, CLI sign-in
// ---------------------------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------------------------
// Short requests: pieces of the prompt a CLI request is sent with
// ---------------------------------------------------------------------------------------------

/** Who is asking and what they may expect, by tier. */
function requestHead(u: any, visitor: boolean) {
 if (u.role === 'owner') return `【命令行短请求】${OWNER}在自己电脑上用 herald 命令发来的请求。本轮内给出答复，不要安排后续唤醒或长期跟踪；耗时的工作提交后告诉他编号，他会自己查。`;
 if (visitor) return `【命令行短请求】来自${OWNER}的访客「${u.name}」（访客账号）。访客只能问问题：可以查资料、搜网页、读对方附带的文件并回答；朋友账号的其它功能（执行类操作、资源和文件下载）都没有，对方要这些就说明访客账号没有这个功能、可以请${OWNER}升级成朋友账号，不要尝试绕过。答案直接写在回复里（对方拿不到你生成的文件）。`;
 return `【命令行短请求】来自${OWNER}的朋友「${u.name}」。${cliPrompt(u)}`;
}
// Friends kept writing "actually do it, not just a plan": doing it is the default for a CLI request.
const DO_IT = '\n对方用命令行发请求，默认就是要你去做：能做的直接做完再答复（提交了作业就给出作业号和怎么查），不要只给计划或命令让对方自己执行；做不了的说清卡在哪一步、缺什么。';
const TEST_NOTE = `\n【功能测试】这是开发者对 ${AGENT} 的测试请求。进展和待确认事项留在终端，测试内容不写进知识库。飞书可做读取及普通文档、表格编辑，请勿向真实用户投递消息或通知。`;

/** One line per other request in progress, with what it holds (extensions' cliBusy, e.g. its jobs). */
function busyLine(t: any) {
 const title = String(t.title).replace(/^命令行：/, '').slice(0, 60);
 const holds = cliBusyText(t.id);
 return `- ${t.id.slice(0, 8)}（${t.status}）${title}${holds ? '；' + holds : ''}`;
}
// The friend's other requests still in progress and the jobs they hold: parallel requests on one plan didn't know
// of each other and blamed "other people's" jobs that were their own.
function busyText(u: any) {
 const busy = db.prepare("SELECT id,title,status FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND status IN ('queued','running','scheduled','awaiting_approval') ORDER BY created")
  .all(u.id) as any[];
 if (!busy.length) return '';
 return `\n对方还有 ${busy.length} 个请求在进行（可能和这条有关：不重复它们在做的事，要接手先看它们的作业和 /workspace/out 里的产物）：\n${busy.map(busyLine).join('\n')}`;
}

const MAX_PROMPT_CHARS = 30000;
const MAX_INLINE_FILES = 20, MAX_UPLOADED_FILES = 50;

/** Files sent inline with the request (base64) land in the requester's workspace under inbox/<tag>/; returns their /workspace paths. */
function saveInlineFiles(u: any, space: string, tag: string, list: any[]) {
 if (list.length > MAX_INLINE_FILES) throw fail('At most 20 files per request', 400);
 const base = u.role === 'owner' ? join(root, 'spaces', space, 'workspace') : ensureWorkspace(u);
 const inbox = join(base, 'inbox');
 const dir = join(inbox, tag);
 mkdirSync(inbox, {recursive: true, mode: 0o770});
 mkdirSync(dir, {mode: 0o770});
 const files: string[] = [];
 try {
  for (const f of list) {
   const name = String(f?.name || '').split(/[\\/]/).pop()!.replace(/[^\w.\-一-龥]/g, '_').slice(0, 120);
   if (!name || name === '.' || name === '..' || typeof f.data !== 'string') throw fail('Invalid file', 400);
   writeFileSync(join(dir, name), Buffer.from(f.data, 'base64'), {mode: 0o660});
   files.push(`/workspace/inbox/${tag}/${name}`);
  }
  const written = files.map(x => join(base, x.slice('/workspace/'.length)));
  for (const p of [inbox, dir, ...written]) chownToWorker(p);
  return {dir, files};
 } catch (err) {
  rmSync(dir, {recursive: true, force: true});
  throw err;
 }
}

export function cliRoutes(app: any) {
 // The public page and changelog (site.ts); a new release's changelog goes to the release chat once the service is up.
 siteRoutes(app, publicUrl);
 setTimeout(() => { try { announceRelease(); } catch (e: any) { event('error', 'CLI 更新公告失败：' + String(e?.message).slice(0, 200)); } }, 60e3).unref();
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

 // -------------------------------------------------------------------------------------------
 // Account
 // -------------------------------------------------------------------------------------------

 app.get('/api/cli/me', async (req: any) => {
  const u = cliUser(req);
  const used = requestsToday(u);
  const active = requestsActive(u);
  const visitor = tierOf(u) === 'visitor';
  const workspace = u.role === 'owner' ? null : {
   used: await duBytes(ensureWorkspace(u)),
   cap: capOf(u),
   fileCap: visitor ? VISITOR_FILE_CAP : GUEST_FILE_CAP,
  };
  return {
   id: u.id, name: u.name, role: u.role, ...cliUserInfo(u), daily: u.daily, usedToday: used,
   active, maxActive: u.role === 'owner' ? null : maxActiveOf(u), feishu: !!u.open_id, keyPrefix: u.keyPrefix || null, since: u.created,
   tier: tierOf(u), workspace,
  };
 });

 // -------------------------------------------------------------------------------------------
 // Short requests
 // -------------------------------------------------------------------------------------------

 app.post('/api/cli/ask', {bodyLimit: 80 * MB}, async (req: any) => {
  let u = cliUser(req);
  const b = req.body || {};
  const prompt = String(b.prompt || '').trim();
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) throw fail('The request is empty or longer than 30,000 characters', 400);
  checkRequestLimits(u);

  const space = u.role === 'owner' ? String(b.space || 'private') : 'guest';
  if (!db.prepare("SELECT id FROM spaces WHERE id=? AND kind NOT IN ('shared')").get(space)) throw fail('Unknown scene', 400);
  // Uploaded files land in the requester's workspace under inbox/<tag>/.
  const tag = localTime().replace(/[-: ]/g, '').slice(2) + '-' + randomBytes(8).toString('hex');
  const inline = Array.isArray(b.files) && b.files.length ? saveInlineFiles(u, space, tag, b.files) : null;
  const files = inline?.files || [];
  // Files sent beforehand with the resumable upload (herald ask -f uses it for anything large).
  try {
   if (Array.isArray(b.uploaded)) {
    for (const x of b.uploaded.slice(0, MAX_UPLOADED_FILES)) {
     const {abs, rel} = inWorkspace(u, String(x), true);
     if (statSync(abs).isFile()) files.push('/workspace/' + rel);
    }
   }
   if (u.role !== 'owner') {
    const used = await duBytes(ensureWorkspace(u), 20000);
    // Other asks or an account change may have won while du ran. taskCreate inserts
    // synchronously before its first await, so keep the rest of admission synchronous.
    u = cliUser(req);
    checkRequestLimits(u);
    if (used > capOf(u)) {
     throw fail(`Your workspace uses ${(used / GB).toFixed(1)} GB, over the ${capOf(u) / GB} GB limit; new requests are paused until the owner cleans it up`, 507);
    }
   }
  } catch (err) {
   if (inline) rmSync(inline.dir, {recursive: true, force: true});
   throw err;
  }

  // --continue reuses the conversation of an earlier request by the same person.
  let sessionKey: string | null = null, test = u.role === 'owner' && b.test === true;
  if (b.continue) {
   const prev: any = db.prepare("SELECT session_key,json_extract(origin,'$.test') test FROM tasks WHERE id LIKE ? AND json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1")
    .get(String(b.continue).slice(0, 36) + '%', u.id);
   if (!prev) throw fail('Request to continue not found', 404);
   sessionKey = prev.session_key;
   if (prev.test || sessionContainsTest(sessionKey)) test = true;
   else if (test && sessionKey) sessionKey += '~test' + randomBytes(6).toString('hex');
  }
  sessionKey ||= `cli-${u.id}-${randomBytes(6).toString('hex')}`;

  const note = String(b.note || '').trim().slice(0, 300);
  const visitor = tierOf(u) === 'visitor';
  const friend = u.role !== 'owner' && !visitor;
  const head = requestHead(u, visitor);
  const doIt = friend ? DO_IT : '';
  const busy = friend ? busyText(u) : '';
  const testNote = test ? TEST_NOTE : '';
  const noteText = note ? `\n对方的任务说明（提交作业或记录时原样放进 note）：${note}` : '';
  const fileList = files.length ? `\n\n对方上传的文件：\n${files.map(f => '- ' + f).join('\n')}` : '';
  const full = `${head}${doIt}${busy}${testNote}${noteText}${fileList}\n\n${prompt}`;
  // The owner may pin the executor for one request (otherwise the main executor runs it).
  const executor = u.role === 'owner' && harnessOf(String(b.executor)) ? String(b.executor) : null;
  const origin = {
   platform: u.role === 'owner' ? 'dashboard' : 'cli', cli: true, cliUser: u.id, cliName: u.name,
   ...(note ? {note} : {}), ...(test ? {test: true} : {}), ...(executor ? {executor} : {}),
  };
  const title = ('命令行：' + prompt.replace(/\s+/g, ' ')).slice(0, 80);
  const id = await taskCreate(space, title, full, 'work', origin, !executor, sessionKey);
  if (executor) {
   db.prepare("UPDATE tasks SET executor=?,status='queued',approved=? WHERE id=?").run(executor, now(), id);
   const {spaceInit} = await import('../../core/tasks/scheduler.ts');
   await spaceInit(space);
  }
  return {id, space, files, executor: executor || mainHarness()};
 });

 const ownTask = (u: any, id: string) => {
  const t: any = db.prepare("SELECT * FROM tasks WHERE id LIKE ? AND json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1")
   .get(String(id).slice(0, 36) + '%', u.id);
  if (!t) throw fail('Request not found', 404);
  // A request the owner handed to another executor (owner_config executor task=this) is answered by the new task.
  let cur = t;
  for (let hop = 0; hop < 3; hop++) {
   const next = JSON.parse(cur.origin || '{}').handedTo;
   const n: any = next && db.prepare("SELECT * FROM tasks WHERE id=? AND json_extract(origin,'$.cliUser')=?").get(next, u.id);
   if (!n) break;
   cur = n;
  }
  return cur;
 };
 // Extensions may redact what goes back to a CLI user (e.g. internal platform names for friends).
 const view = (u: any, t: any) => ({
  id: t.id, title: t.title, status: t.status, created: t.created, updated: t.updated,
  nextWake: t.status === 'scheduled' ? t.next_wake : null,
  result: t.result ? cliRedact(u, String(t.result)) : null,
  error: t.error ? cliRedact(u, String(t.error)).slice(0, 800) : null,
 });
 // Progress the request sent while working (send_message, rounds that wait for a job), and hand-overs between executors.
 const messages = (u: any, t: any) => {
  const rows = db.prepare("SELECT id,kind,message,created FROM events WHERE task_id=? AND (kind='cli_message' OR (kind='progress' AND message LIKE '%接着做%')) ORDER BY id")
   .all(t.id) as any[];
  return rows.map(e => ({id: e.id, at: e.created, text: cliRedact(u, String(e.message))}));
 };

 app.get('/api/cli/tasks', async (req: any) => {
  const u = cliUser(req);
  const rows = db.prepare("SELECT * FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 ORDER BY created DESC LIMIT 15")
   .all(u.id) as any[];
  return rows.map(t => ({...view(u, t), result: t.result ? String(cliRedact(u, t.result)).slice(0, 120) : null}));
 });
 app.get('/api/cli/tasks/:id', async (req: any) => {
  const u = cliUser(req), t = ownTask(u, req.params.id);
  return {...view(u, t), messages: messages(u, t)};
 });
 app.post('/api/cli/tasks/:id/cancel', async (req: any) => {
  const u = cliUser(req), t = ownTask(u, req.params.id);
  if (!['queued', 'scheduled', 'running', 'awaiting_approval'].includes(t.status)) return {status: t.status};
  db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id=?").run(now(), t.id);
  await stopTask(t.id);
  event('progress', '命令行请求已取消', t.space_id, t.id);
  return {status: 'cancelled'};
 });

 // -------------------------------------------------------------------------------------------
 // The requester's own files (uploads and results)
 // -------------------------------------------------------------------------------------------

 // Direct uploads (no Herald run): resumable chunks appended to <path>.part, verified by SHA-256 at the end.
 // ?<target>=<id> (an extension's upload target, e.g. a sandbox): the file is staged on the server only until it has
 // been pushed there.
 const targetOf = (q: any) => {
  const name = uploadTargetNames().find(n => q?.[n]);
  return name ? {name, id: String(q[name])} : null;
 };
 const findTarget = (u: any, q: any) => {
  const t = targetOf(q);
  return t ? {...t, found: uploadTargetOf(t.name)!.find(u, t.id)} : null;
 };
 const stagePath = (q: any) => {
  const t = targetOf(q);
  if (!t) return q?.path;
  const id = t.id.replace(/[^\w-]/g, '');
  return `${t.name}-staging/${id}/${createHash('sha1').update(String(q.path)).digest('hex').slice(0, 16)}`;
 };
 const CHUNK_LIMIT = 17 * MB;
 app.addContentTypeParser('application/octet-stream', {parseAs: 'buffer', bodyLimit: CHUNK_LIMIT}, (_req: any, body: any, done: any) => done(null, body));
 app.get('/api/cli/upload', async (req: any) => {
  const u = cliUser(req);
  findTarget(u, req.query);
  const {abs, rel} = inWorkspace(u, stagePath(req.query));
  return {
   path: '/workspace/' + rel,
   partial: existsSync(abs + '.part') ? statSync(abs + '.part').size : 0,
   exists: existsSync(abs) ? statSync(abs).size : null,
  };
 });
 app.put('/api/cli/upload', async (req: any) => {
  const u = cliUser(req);
  const box = findTarget(u, req.query);
  const dest = String(req.query?.path || '');
  if (box && !dest.startsWith('/')) throw fail(`With --${box.name} the destination must be an absolute path there`, 400);
  const {base, abs, rel} = inWorkspace(u, stagePath(req.query));
  const visitor = tierOf(u) === 'visitor';
  if (visitor && (box || !/^\/?(workspace\/)?inbox\//.test(dest))) throw fail('Visitors can only attach files to a question (herald ask -f)', 403);
  if (visitor && Number(req.query?.total) > VISITOR_FILE_CAP) throw fail('Visitor attachments are limited to 50 MB per file', 413);
  if (!box && u.role !== 'owner' && Number(req.query?.total) > GUEST_FILE_CAP) throw fail(bigFileHint(), 413);

  const offset = Number(req.query?.offset), total = Number(req.query?.total);
  const chunk: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const validRange = Number.isSafeInteger(offset) && Number.isSafeInteger(total) && offset >= 0 && total >= 0 && offset + chunk.length <= total;
  if (!validRange) throw fail('Bad offset/total', 400);
  const part = abs + '.part', have = existsSync(part) ? statSync(part).size : 0;
  if (offset !== have) throw Object.assign(fail(`Resume from ${have}`, 409), {partial: have});
  if (offset === 0 && u.role !== 'owner') {
   const used = await duBytes(base);
   if (used + total > capOf(u)) {
    throw fail(`Not enough space: workspace uses ${(used / GB).toFixed(1)} GB of ${capOf(u) / GB} GB; this file needs ${(total / GB).toFixed(2)} GB. Delete something with herald rm first.`, 507);
   }
  }
  mkdirSync(dirname(abs), {recursive: true, mode: 0o770});
  const fd = openSync(part, offset === 0 ? 'w' : 'a', 0o660);
  try { writeSync(fd, chunk); } finally { closeSync(fd); }
  const size = offset + chunk.length;
  if (size < total) return {partial: size};

  renameSync(part, abs);
  chownUp(base, abs);
  const sha256 = await sha256File(abs);
  if (box) {
   // The extension pushes the staged file to its target; the staged copy goes either way.
   let shown: string;
   try { shown = await uploadTargetOf(box.name)!.push(u, box.found, rel, dest); }
   finally { rmSync(abs, {force: true}); }
   return {path: shown, size, sha256};
  }
  return {path: '/workspace/' + rel, size, sha256};
 });
 app.delete('/api/cli/files', async (req: any) => {
  const u = cliUser(req), {abs, rel} = inWorkspace(u, req.query?.path, true);
  const st = statSync(abs);
  if (st.isDirectory() && req.query?.recursive !== '1') throw fail('That is a directory; use herald rm -r', 400);
  rmSync(abs, {recursive: true, force: true});
  rmSync(abs + '.part', {force: true});
  return {removed: '/workspace/' + rel};
 });

 const MAX_LISTED_ENTRIES = 500;
 app.get('/api/cli/files', async (req: any, reply: any) => {
  const u = cliUser(req), base = ownWorkspace(u);
  const rel = String(req.query?.path || '').replace(/^\/?(workspace\/?)?/, '');
  let real: string;
  try { real = realpathSync(join(base, rel)); } catch { throw fail('File not found', 404); }
  const realBase = realpathSync(base);
  if (real !== realBase && !real.startsWith(realBase + '/')) throw fail('Path outside your workspace', 403);
  const st = statSync(real);
  if (st.isDirectory()) {
   const entries = readdirSync(real, {withFileTypes: true}).filter(e => !e.name.startsWith('.')).slice(0, MAX_LISTED_ENTRIES);
   return entries.map(e => {
    const s = statSync(join(real, e.name));
    return {name: e.name + (e.isDirectory() ? '/' : ''), size: e.isDirectory() ? null : s.size, modified: s.mtime.toISOString()};
   });
  }
  // Downloads resume with "Range: bytes=<start>-".
  const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''));
  if (m && Number(m[1]) < st.size) {
   const start = Number(m[1]);
   return reply.code(206).type('application/octet-stream')
    .header('accept-ranges', 'bytes')
    .header('content-range', `bytes ${start}-${st.size - 1}/${st.size}`)
    .header('content-length', st.size - start)
    .send(createReadStream(real, {start}));
  }
  return reply.type('application/octet-stream').header('accept-ranges', 'bytes').header('content-length', st.size).send(createReadStream(real));
 });

 // -------------------------------------------------------------------------------------------
 // Owner administration of CLI accounts
 // -------------------------------------------------------------------------------------------

 const MAX_DAILY = 500;
 /** Default daily request limit of a tier. */
 const defaultDaily = (role: string) => role === 'visitor' ? 20 : 100;
 /** Columns an extension asked to write for this user (names come from extension code, never from the request). */
 const writeExtraColumns = (id: string, columns: Record<string, any>) => {
  for (const [k, v] of Object.entries(columns)) {
   if (!/^[a-z_]+$/.test(k)) throw fail(`Bad column ${k}`, 500);
   db.prepare(`UPDATE cli_users SET ${k}=? WHERE id=?`).run(v, id);
  }
 };
 // Named secrets for self-installed extensions (core/broker/secrets.ts): set from stdin, so they never pass a model.
 app.get('/api/cli/secrets', async (req: any) => { ownerOnly(cliUser(req)); return listSecrets(); });
 app.post('/api/cli/secrets', async (req: any) => { ownerOnly(cliUser(req)); return saveSecret(req.body?.name, {[String(req.body?.field || 'value')]: req.body?.value}, '本人命令行'); });
 app.delete('/api/cli/secrets/:name', async (req: any) => { ownerOnly(cliUser(req)); return removeSecret(req.params.name, '本人命令行'); });
 app.get('/api/cli/admin/users', async (req: any) => {
  ownerOnly(cliUser(req));
  const users = db.prepare('SELECT * FROM cli_users ORDER BY created').all() as any[];
  return users.map(u => ({
   id: u.id, name: u.name, role: u.role, status: u.status, ...cliUserInfo(u), daily: u.daily, note: u.note, feishu: !!u.open_id, created: u.created,
   keys: (db.prepare('SELECT prefix,label,created,last_used FROM cli_keys WHERE user_id=?').all(u.id) as any[]),
  }));
 });
 app.post('/api/cli/admin/users', async (req: any) => {
  ownerOnly(cliUser(req));
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw fail('Missing name', 400);
  if (db.prepare('SELECT id FROM cli_users WHERE name=?').get(name)) throw fail('A user with that name exists', 409);
  const role = req.body?.role === undefined ? 'friend' : String(req.body.role);
  if (!CLI_ROLES.includes(role)) throw fail(`Role must be one of: ${CLI_ROLES.join(', ')}`, 400);
  const id = 'u' + randomBytes(4).toString('hex');
  const daily = clamp(Number(req.body?.daily) || defaultDaily(role), 1, MAX_DAILY);
  db.prepare("INSERT INTO cli_users(id,name,role,status,daily,note,created) VALUES(?,?,?,'active',?,?,?)")
   .run(id, name, role, daily, String(req.body?.note || '').slice(0, 200), now());
  writeExtraColumns(id, cliUserPatch(req.body || {}, {role, roleChanged: false, isNew: true}).columns);
  event('auth', `命令行用户已创建：${name}（${role}）`);
  return {id, name, key: issueKey(id, 'issued')};
 });
 app.patch('/api/cli/admin/users/:id', async (req: any) => {
  ownerOnly(cliUser(req));
  const u = findCliAccount(String(req.params.id)), b = req.body || {};
  if (u.role === 'owner' && b.status && b.status !== 'active') throw fail('The owner account cannot be disabled', 400);
  const status = b.status ? String(b.status) : u.status;
  if (!['active', 'pending', 'revoked'].includes(status)) throw fail('Invalid status', 400);
  const role = b.role === undefined ? u.role : String(b.role);
  if (u.role === 'owner' ? role !== 'owner' : !CLI_ROLES.includes(role)) {
   throw fail(u.role === 'owner' ? 'The owner\'s role cannot change' : `Role must be one of: ${CLI_ROLES.join(', ')}`, 400);
  }
  // A tier change without explicit limits takes that tier's defaults (visitors: 20 requests a day; extensions reset theirs).
  if (role !== u.role && b.daily === undefined) b.daily = defaultDaily(role);
  const daily = b.daily !== undefined ? clamp(Number(b.daily) || 1, 1, MAX_DAILY) : u.daily;
  const note = b.note !== undefined ? String(b.note).slice(0, 200) : u.note;
  const extra = cliUserPatch(b, {role, roleChanged: role !== u.role, isNew: false});
  await setCliAccountStatus(u.id, status, () => {
   db.prepare('UPDATE cli_users SET role=?,daily=?,note=? WHERE id=?').run(role, daily, note, u.id);
   writeExtraColumns(u.id, extra.columns);
  });
  const roleText = role !== u.role ? `，分组 ${role}` : '';
  const extraText = extra.notes.map(n => '，' + n).join('');
  event('auth', `命令行用户 ${u.name}：${status}${roleText}${extraText}`);
  return {id: u.id, status, role};
 });
 app.post('/api/cli/admin/keys', async (req: any) => {
  ownerOnly(cliUser(req));
  const u = findCliAccount(String(req.body?.user || ''));
  if (u.status !== 'active') throw fail('User is not active', 409);
  return {user: u.name, key: issueKey(u.id, String(req.body?.label || 'issued'))};
 });
 app.delete('/api/cli/admin/keys/:prefix', async (req: any) => {
  ownerOnly(cliUser(req));
  const r = db.prepare('DELETE FROM cli_keys WHERE prefix=?').run(String(req.params.prefix));
  return {deleted: r.changes};
 });

 // Installer and the CLI itself (public, no secrets inside).
 // Update check: the CLI sends the sha256 of its own file. Only when it is the latest does the server hand out a
 // "checked, up to date" stamp, valid 1 hour (new versions reach everyone within the hour); otherwise it answers with the latest sha to download.
 app.get('/api/cli/client', async (req: any, reply: any) => {
  const user = cliUser(req);
  const role = tierOf(user);
  return reply.header('Cache-Control', 'private, no-store').header('Vary', 'Authorization')
   .send({id: user.id, role, name: user.name, scripts: cliScripts(role)});
 });
 const STAMP_TTL_MS = 36e5;
 app.get('/cli/version', perMinute(120), async (req: any) => {
  // The anonymous installer and version check use the same public executable.
  const src = cliText(publicUrl());
  const latest = createHash('sha256').update(src).digest('hex');
  const version = /const VERSION = '([^']+)'/.exec(src)?.[1] || '', released = /RELEASED = '([^']+)'/.exec(src)?.[1] || '';
  if (String(req.query?.sha || '') !== latest) return {latest: false, sha: latest, version, released};
  const stamp = {
   sha: latest, version, released, checked: new Date().toISOString(), expires: new Date(Date.now() + STAMP_TTL_MS).toISOString(),
   note: 'Update check complete: Herald CLI is up to date',
  };
  return {latest: true, version, released, stamp};
 });
 app.get('/cli/herald', async (_req: any, reply: any) => reply.type('text/javascript; charset=utf-8').send(cliText(publicUrl())));
 app.get('/cli/install.sh', async (_req: any, reply: any) => {
  const url = new URL(publicUrl() || 'http://127.0.0.1:18760');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
   throw fail('CLI 安装地址需要 HTTPS，或本机 HTTP', 400);
  }
  const base = url.href.replace(/\/+$/, '');
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  return reply.type('text/x-shellscript; charset=utf-8').send(`#!/bin/sh
# Herald CLI installer (needs Node.js 18+)
set -eu
umask 077
command -v node >/dev/null 2>&1 || { echo "Node.js 18 or newer is required: https://nodejs.org" >&2; exit 1; }
mkdir -p "$HOME/.local/bin"
tmp=$(mktemp "$HOME/.local/bin/.herald.XXXXXX")
trap 'rm -f "$tmp"' EXIT
status=$(curl -fsS -w '%{http_code}' ${quote(base + '/cli/herald')} -o "$tmp")
[ "$status" = 200 ] || { echo "Unexpected CLI download status $status" >&2; exit 1; }
chmod 755 "$tmp"
mv -f "$tmp" "$HOME/.local/bin/herald"
CFG="\${XDG_CONFIG_HOME:-$HOME/.config}/herald"; [ -f "$CFG/config.json" ] || { mkdir -p "$CFG"; printf '%s\\n' ${quote(JSON.stringify({server: base}))} > "$CFG/config.json"; }
echo "Installed to $HOME/.local/bin/herald"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Note: add $HOME/.local/bin to your PATH";; esac
echo "Next: herald login (Feishu) or herald login --key <key>"
`);
 });
 // Extensions' CLI API (/api/cli/<their paths>), authenticated with the same keys.
 mountCliRoutes(app, {cliUser, ownerOnly});
}

