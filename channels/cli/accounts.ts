// CLI keys and accounts: issuing keys, who a request is from (cliUser, ownerOnly), each user's workspace and disk caps,
// and request limits per tier. Part of the CLI server (server.ts).
import {randomBytes, createHash} from 'node:crypto';
import {mkdirSync, chownSync, realpathSync, createReadStream} from 'node:fs';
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
export function ensureWorkspace(u: any) {
 const dir = workspaceRoot(u);
 mkdirSync(dir, {recursive: true, mode: 0o770});
 chownToWorker(dir);
 return dir;
}
/** The owner's workspace as is; a friend's is created on first use. */
export const ownWorkspace = (u: any) => u.role === 'owner' ? workspaceRoot(u) : ensureWorkspace(u);

const GUEST_CAP = 20 * GB;
// Visitors only attach files to questions: smaller per file and in total, and only under inbox/.
const VISITOR_CAP = GB;
export const VISITOR_FILE_CAP = 50 * MB;
export const capOf = (u: any) => tierOf(u) === 'visitor' ? VISITOR_CAP : GUEST_CAP;
// Friends keep only small files on the Herald server; big data (weights, datasets) belongs on their own SSH server,
// behind a direct link, or pushed to an extension's upload target.
export const GUEST_FILE_CAP = 500 * MB;
export const bigFileHint = () => [`Files over 500 MB (model weights, datasets) do not go to the ${AGENT} server. `
 + `Best: keep them on your own SSH server, or give ${AGENT} a direct download link.`, ...uploadTargetHints()].join(' ');
/** Disk usage of a directory in bytes (0 when du fails or times out). */
export const duBytes = (dir: string, timeout = 30000) => new Promise<number>(res => {
 execFile('du', ['-sb', dir], {timeout}, (_e, out) => res(Number(String(out).split(/\s/)[0]) || 0));
});
/** A path inside the requester's workspace (created parents allowed); never the workspace itself or a dot-dir like .ssh. */
export function inWorkspace(u: any, rel: string, mustExist = false): {base: string, abs: string, rel: string} {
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
 if (requestsToday(u) >= u.daily) throw fail(`Daily request limit reached (${u.daily})`, 429);
 const maxActive = maxActiveOf(u);
 if (u.role !== 'owner' && requestsActive(u) >= maxActive) {
  const plural = maxActive > 1;
  throw fail(`You already have ${maxActive} request${plural ? 's' : ''} in progress; wait for ${plural ? 'one' : 'it'} to finish`, 429);
 }
}
