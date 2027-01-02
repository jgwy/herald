// Dashboard routes for a scene's workspace files, plus expiring download links for oversized chat attachments.
// Paths never leave their base directory.
import {randomBytes} from 'node:crypto';
import {
 closeSync, constants as fsc, createReadStream, existsSync, fstatSync,
 mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import {join, resolve, basename} from 'node:path';
import {db, now, root} from '../store.ts';
import {memberWorkspace} from '../container/files.ts';
import {profile} from '../profile.mjs';
import {requireSpaceAccess} from '../auth/guard.ts';

db.exec('CREATE TABLE IF NOT EXISTS temp_downloads(token TEXT PRIMARY KEY,path TEXT NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,expires TEXT NOT NULL,created TEXT NOT NULL)');

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
const DOWNLOADS_DIR = () => join(root, 'control', 'downloads');
const O_READ_NOFOLLOW = fsc.O_RDONLY | (fsc.O_NOFOLLOW || 0) | (fsc.O_NONBLOCK || 0);
const COPY_CHUNK = 1024 * 1024;

function openVerifiedRegular(file: string): {fd: number, size: number} {
 const fd = openSync(file, O_READ_NOFOLLOW);
 try {
  const st = fstatSync(fd);
  if (!st.isFile()) throw fail('不是普通文件', 404);
  return {fd, size: st.size};
 } catch (e) {
  closeSync(fd);
  throw e;
 }
}

/** Create a time-limited public download link by copying a verified regular file into a root-owned directory. */
export function createTempDownload(realPath: string, name: string, size: number, ttlHours = 48) {
 const src = openVerifiedRegular(realPath);
 const token = randomBytes(18).toString('base64url');
 const dlDir = DOWNLOADS_DIR();
 const dstPath = join(dlDir, token);
 let dstFd = -1;
 let copied = 0;
 try {
  mkdirSync(dlDir, {recursive: true, mode: 0o700});
  dstFd = openSync(dstPath, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW || 0), 0o600);
  const buf = Buffer.allocUnsafe(Math.min(COPY_CHUNK, Math.max(1, src.size)));
  for (;;) {
   const n = readSync(src.fd, buf, 0, buf.length, null);
   if (n <= 0) break;
   let written = 0;
   while (written < n) written += writeSync(dstFd, buf, written, n - written);
   copied += n;
  }
 } catch (e) {
  if (dstFd >= 0) { closeSync(dstFd); dstFd = -1; }
  try { unlinkSync(dstPath); } catch {}
  throw e;
 } finally {
  if (dstFd >= 0) closeSync(dstFd);
  closeSync(src.fd);
 }
 const storedSize = copied || size;
 const created = now(), expires = new Date(Date.now() + ttlHours * 3600e3).toISOString();
 db.prepare('INSERT INTO temp_downloads(token,path,name,size,expires,created) VALUES(?,?,?,?,?,?)')
  .run(token, dstPath, name, storedSize, expires, created);
 const base = String(profile.publicUrl || '').replace(/\/+$/, '');
 return {token, url: `${base}/dl/${token}/${encodeURIComponent(name)}`, expires};
}

/** Remove expired temporary download link records and their root-owned copies. */
export function pruneTempDownloads() {
 const ts = now();
 const dlBase = resolve(DOWNLOADS_DIR()) + '/';
 const expired = db.prepare('SELECT token,path FROM temp_downloads WHERE expires<=?').all(ts) as {token: string, path: string}[];
 for (const row of expired) {
  const target = resolve(String(row.path || ''));
  if (!target.startsWith(dlBase)) continue;
  try { unlinkSync(target); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
 }
 return db.prepare('DELETE FROM temp_downloads WHERE expires<=?').run(ts).changes;
}

/** Resolves `path` inside `base` (following symlinks) or throws 404/403. */
function inside(base: string, path: string) {
 let target: string;
 try { target = realpathSync(resolve(base, path || '.')); } catch { throw fail('文件不存在', 404); }
 if (target !== base && !target.startsWith(base + '/')) throw fail('文件不属于当前空间', 403);
 return target;
}

function workspacePath(space: string, path: string, userId?:string) {
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(space)) throw fail('空间不存在', 404);
 const dir = userId ? memberWorkspace(space,userId) : join(root, 'spaces', space, 'workspace');
 if (!existsSync(dir)) throw fail('文件不存在', 404);
 return inside(realpathSync(dir), path);
}

function download(reply: any, file: string, name?: string) {
 let opened: {fd: number, size: number};
 try {
  opened = openVerifiedRegular(file);
 } catch (e: any) {
  if (e?.statusCode) throw e;
  throw fail('下载链接已过期或文件不存在', 404);
 }
 reply.header('Content-Type', 'application/octet-stream')
  .header('Content-Length', opened.size)
  .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name || basename(file))}`);
 return createReadStream('', {fd: opened.fd, autoClose: true});
}

export function artifactRoutes(app: any) {
 // Expiring download links for oversized chat attachments (public by unguessable token).
 app.get('/dl/:token/:name', {config: {rateLimit: {max: 60, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  const token = String(req.params.token || '');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) throw fail('下载链接已过期或文件不存在', 404);
  const row: any = db.prepare('SELECT path,name,expires FROM temp_downloads WHERE token=?').get(token);
  if (!row || row.expires <= now()) throw fail('下载链接已过期或文件不存在', 404);
  const dlBase = resolve(DOWNLOADS_DIR()) + '/';
  if (!resolve(String(row.path || '')).startsWith(dlBase)) throw fail('下载链接已过期或文件不存在', 404);
  return download(reply, row.path, row.name);
 });

 // Directory listing: directories first, then files by name. Symlinks are hidden.
 app.get('/api/files/:space', async (req: any) => {
  const actor = requireSpaceAccess(req, String(req.params.space || ''), 'read');
  const userId = req.query.workspace === 'mine' ? actor.userId : undefined;
  if (userId && !existsSync(memberWorkspace(req.params.space,userId))) return [];
  const dir = workspacePath(req.params.space, String(req.query.path || '.'), userId);
  if (!statSync(dir).isDirectory()) throw fail('请选择目录', 400);
  return readdirSync(dir, {withFileTypes: true})
   .filter(f => !f.isSymbolicLink())
   .map(f => ({name: f.name, directory: f.isDirectory(), size: f.isFile() ? statSync(join(dir, f.name)).size : 0}))
   .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
 });

 app.get('/api/files/:space/download', async (req: any, reply: any) => {
  const actor = requireSpaceAccess(req, String(req.params.space || ''), 'read');
  const userId = req.query.workspace === 'mine' ? actor.userId : undefined;
  const file = workspacePath(req.params.space, String(req.query.path || ''), userId);
  return download(reply, file);
 });
}
