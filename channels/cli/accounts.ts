import {t as msg} from '../../core/i18n/server.ts';
// CLI keys and accounts: issuing keys, who a request is from (cliUser, ownerOnly), each user's workspace and disk caps,
// and request limits per tier. Part of the CLI server (server.ts).
import {randomBytes, createHash} from 'node:crypto';
import {mkdirSync, chownSync, lstatSync, realpathSync, createReadStream} from 'node:fs';
import {dirname} from 'node:path';
import {join, resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {db, root, hash, now, getSetting, nextSpacePosition} from '../../core/store.ts';
import {AGENT, OWNER, profile, localTime, tzOffset, CLI_KEY_PREFIX} from '../../core/profile.mjs';
import {uploadTargetHints} from '../../core/extensions.ts';
import {tierOf} from '../../core/access/index.ts';
import {setWho} from '../../core/observe.ts';
import './guest.ts';   // creates cli_users, which the rows below need
export const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
export const publicUrl = () => String(getSetting('publicUrl', profile.publicUrl)).replace(/\/+$/, '');
/** Start of today in the configured time zone, as a UTC ISO string. */
const dayStart = () => {
 const u = new Date(localTime(new Date(), 10) + 'T00:00:00Z');
 return new Date(u.getTime() - tzOffset(u) * 60e3).toISOString();
};
export const GB = 1024 ** 3;
export const MB = 1024 ** 2;
/** uid/gid of the worker user inside task containers; files it must read or write are chowned to it. */
const WORKER_UID = 10001;
export const chownToWorker = (p: string) => { try { chownSync(p, WORKER_UID, WORKER_UID); } catch {} };
export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
/** Fastify route options: at most `max` calls a minute. */
export const perMinute = (max: number) => ({config: {rateLimit: {max, timeWindow: '1 minute'}}});

// The guest scene and the owner's CLI account exist from the first start.
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created,position) VALUES('guest','访客（命令行）','guest',?,?)")
 .run(now(), nextSpacePosition());
db.prepare("INSERT OR IGNORE INTO cli_users(id,name,role,status,daily,created) VALUES('owner',?,'owner','active',1000,?)")
 .run(OWNER, now());

export function issueKey(userId: string, label: string) {
 const key = CLI_KEY_PREFIX + randomBytes(24).toString('base64url');
 db.prepare('INSERT INTO cli_keys VALUES(?,?,?,?,?,NULL)').run(hash(key), userId, label.slice(0, 60), key.slice(CLI_KEY_PREFIX.length, CLI_KEY_PREFIX.length + 8), now());
 return key;
}

// Fastify supplies the registered template. Only the fallback for callers without a
// matched route sees an actual task id. requestRoutes still checks the task owner.
const VISITOR_API = /^\/api\/cli\/(me|client|ask|ask\/prepare|upload|tasks(\/(:id|[\w-]+)(\/cancel)?)?)$/;
export function cliUser(req: any) {
 const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
 if (!/^[a-z]{2,8}_[A-Za-z0-9_-]{16,}$/.test(key)) throw fail(msg('Not signed in: run herald login',"尚未登录，请运行 herald login"), 401);
 const row: any = db.prepare('SELECT u.*, k.hash khash, k.prefix keyPrefix FROM cli_keys k JOIN cli_users u ON u.id=k.user_id WHERE k.hash=?').get(hash(key));
 if (!row) throw fail(msg('Invalid or revoked key; run herald login again',"密钥无效或已被撤销，请重新运行 herald login"), 401);
 setWho(req, 'cli:' + row.id);
 if (row.status !== 'active') {
  throw fail(row.status === 'pending' ? msg('Your account is awaiting approval',"你的账号正在等待审批") : msg('Your account is disabled',"你的账号已停用"), 403);
 }
 // Visitors reach only their questions (ask, status, cancel, attachments) and whoami; this covers extension routes too.
 const path = req.routeOptions?.url || String(req.url || '').split('?')[0];
 if (tierOf(row) === 'visitor' && !VISITOR_API.test(path)) {
  throw fail(msg('Not available for visitor accounts: visitors can ask questions only (the owner can upgrade your account)',"访客账号仅能提问。如需该功能，请联系所有者升级为成员账号"), 403);
 }
 db.prepare('UPDATE cli_keys SET last_used=? WHERE hash=?').run(now(), row.khash);
 return row;
}
export const ownerOnly = (u: any) => { if (u.role !== 'owner') throw fail(msg('Only the owner can use this command',"只有所有者能使用该命令"), 403); };

const workspaceRoot = (u: any) => u.role === 'owner'
 ? join(root, 'spaces', 'private', 'workspace')
 : join(root, 'spaces', 'guest', 'workspace', u.id);
export function ensureWorkspace(u: any) {
 const dir = workspaceRoot(u);
 mkdirSync(dir, {recursive: true, mode: 0o770});
 chownToWorker(dir);
 return dir;
}
// A CLI attachment must use the same directory that workspaceOf mounts for this request.
export function attachmentWorkspace(u: any, space?: string) {
 if (!space) return ownWorkspace(u);
 if (u.role !== 'owner') throw fail(msg('Only the owner can choose a scene',"只有所有者能选择空间"), 403);
 if (!db.prepare("SELECT 1 FROM spaces WHERE id=? AND kind!='shared'").get(space)) throw fail(msg('Unknown scene',"找不到该空间"), 400);
 const dir = join(root, 'spaces', space, 'workspace', space === 'guest' ? u.id : '');
 mkdirSync(dir, {recursive: true, mode: 0o770});
 return dir;
}
/** The owner's workspace as is; a member's is created on first use. */
export const ownWorkspace = (u: any) => u.role === 'owner' ? workspaceRoot(u) : ensureWorkspace(u);

const GUEST_CAP = 10 * GB;
// Visitors only attach files to questions: smaller per file and in total, and only under inbox/.
const VISITOR_CAP = GB;
export const VISITOR_FILE_CAP = 50 * MB;
export const capOf = (u: any) => tierOf(u) === 'visitor' ? VISITOR_CAP : GUEST_CAP;
// Extensions may offer separate upload targets for files over the local limit.
export const GUEST_FILE_CAP = 500 * MB;
export const bigFileHint = () => [msg('The {agent} workspace accepts files up to 500 MB each. For larger files, provide an accessible download link.', '{agent} 工作区单个文件上限为 500 MB。更大的文件可提供可访问的下载链接。', {agent:AGENT}), ...uploadTargetHints()].join(' ');
export function checkFileSize(u: any, bytes: number, external = false) {
 if (tierOf(u) === 'visitor' && bytes > VISITOR_FILE_CAP) throw fail(msg('Visitor attachments are limited to 50 MB per file',"访客每个附件最多 50 MB"), 413);
 if (!external && u.role !== 'owner' && bytes > GUEST_FILE_CAP) throw fail(bigFileHint(), 413);
}

const DU_CACHE_TTL_MS = 10_000;
const duCache = new Map<string, {at: number; bytes: number}>();
export function invalidateDuCache(dir: string) {
 duCache.delete(resolve(dir));
}
/** Only informational reads may use cached or unavailable usage. Admission must measure disk usage. */
export const duBytes = (dir: string, timeout = 30000, fresh = false) => {
 const key = resolve(dir);
 if (!fresh) {
  const hit = duCache.get(key);
  if (hit && Date.now() - hit.at < DU_CACHE_TTL_MS) return Promise.resolve(hit.bytes);
 }
 return new Promise<number>((res, reject) => {
  const darwin = process.platform === 'darwin';
  execFile('du', [darwin ? '-skA' : '-sb', dir], {timeout}, (err, out) => {
   const bytes = Number(String(out).trim().split(/\s/)[0]) * (darwin ? 1024 : 1);
   if (err || !String(out).trim() || !Number.isSafeInteger(bytes) || bytes < 0) {
    if (fresh) reject(fail(msg('Could not measure workspace usage. Retry the upload or request.',"无法统计工作区用量，请重试上传或请求。"), 503));
    else res(0);
    return;
   }
   if (!fresh) {
    duCache.set(key, {at: Date.now(), bytes});
    while (duCache.size > 500) {
     const oldest = duCache.keys().next().value;
     if (oldest === undefined) break;
     duCache.delete(oldest);
    }
   }
   res(bytes);
  });
 });
};
/** A path inside the requester's workspace (created parents allowed); never the workspace itself, a dot-dir, or any symlink. */
export function inWorkspace(u: any, rel: string, mustExist = false, space?: string): {base: string, abs: string, rel: string} {
 const base = attachmentWorkspace(u, space);
 const raw = String(rel || '');
 if (raw.includes('\0') || raw.includes('\\')) throw fail(msg('Invalid path (no null or backslash)',"路径不能包含空字符或反斜杠"), 400);
 const clean = raw.replace(/^\/?(workspace\/?)?/, '').replace(/\/+$/, '');
 const badPart = (p: string) => !p || p === '.' || p === '..' || p.startsWith('.');
 const parts = clean ? clean.split('/') : [];
 if (!parts.length || parts.some(badPart)) throw fail(msg('Invalid path (no empty, .., or hidden components)',"路径中不能有空名称、.. 或隐藏项"), 400);
 const abs = resolve(base, clean);
 if (!abs.startsWith(base + '/')) throw fail(msg('Path outside your workspace',"路径超出你的工作区范围"), 403);
 let realBase: string;
 try { realBase = realpathSync(base); } catch { throw fail(msg('Workspace unavailable',"工作区不可用"), 500); }
 // Walk every existing component from base down and reject any symlink.
 let cur = base;
 let deepestExisting = base;
 for (let i = 0; i < parts.length; i++) {
  cur = join(cur, parts[i]);
  let st;
  try { st = lstatSync(cur); } catch (e: any) {
   if (e?.code === 'ENOENT') {
    if (mustExist) throw fail(msg('File not found',"找不到文件"), 404);
    break;
   }
   throw e;
  }
  if (st.isSymbolicLink()) throw fail(msg('Symlinks are not allowed in workspace paths',"工作区路径不能包含符号链接"), 403);
  deepestExisting = cur;
 }
 let realParent: string;
 try { realParent = realpathSync(deepestExisting); } catch { throw fail(msg('Path outside your workspace',"路径超出你的工作区范围"), 403); }
 if (realParent !== realBase && !realParent.startsWith(realBase + '/')) {
  throw fail(msg('Path outside your workspace',"路径超出你的工作区范围"), 403);
 }
 return {base, abs, rel: clean};
}
export const sha256File = (p: string) => new Promise<string>((res, rej) => {
 const h = createHash('sha256');
 createReadStream(p).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej);
});
/** Chown `abs` and every parent up to and including `base` to the worker user. */
export const chownUp = (base: string, abs: string) => {
 for (let p = abs; p.startsWith(base); p = dirname(p)) {
  chownToWorker(p);
  if (p === base) break;
 }
};


// CLI requests of one user: today's count (the daily limit) and those still queued or running (the parallel limit).
export const requestsToday = (u: any): number => (db.prepare(
 "SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND created>=?",
).get(u.id, dayStart()) as any).n;
export const requestsActive = (u: any): number => (db.prepare(
 "SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND status IN ('queued','running')",
).get(u.id) as any).n;
/** Requests a non-owner may have in progress at once. */
export const maxActiveOf = (u: any) => tierOf(u) === 'visitor' ? 1 : 3;

export function checkRequestLimits(u: any) {
 if (requestsToday(u) >= u.daily) throw fail(msg('Daily request limit reached ({n})','已达到每日请求上限（{n} 次）',{n:u.daily}), 429);
 const maxActive = maxActiveOf(u);
 if (u.role !== 'owner' && requestsActive(u) >= maxActive) {
  const plural = maxActive > 1;
  throw fail(msg(`You already have ${maxActive} request${plural ? 's' : ''} in progress; wait for ${plural ? 'one' : 'it'} to finish`,`已有 ${maxActive} 个请求在进行，请等待其中一个完成。`), 429);
 }
}
