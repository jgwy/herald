import {t as msg} from '../../core/i18n/server.ts';
// The requester's own files: resumable uploads (also to an extension's upload target), listing,
// download and delete. Part of the CLI server (server.ts).
import {createHash} from 'node:crypto';
import {
 closeSync, constants as fsc, createReadStream, fstatSync, lstatSync, mkdirSync,
 openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs';
import {dirname, join} from 'node:path';
import {uploadTargetNames, uploadTargetOf} from '../../core/extensions.ts';
import {tierOf} from '../../core/access/index.ts';
import {MB, capOf, checkFileSize, chownUp, cliUser, fail, inWorkspace, invalidateDuCache, ownWorkspace, sha256File} from './accounts.ts';
import {releaseUpload, withQuotaLock, withUploadLock, writeWithinQuota} from './quota.ts';

const O_NOFOLLOW = fsc.O_NOFOLLOW || 0;
function lstatOrNull(p: string) {
 try { return lstatSync(p); } catch (e: any) { if (e?.code === 'ENOENT') return null; throw e; }
}
function rejectSymlink(p: string) {
 const st = lstatOrNull(p);
 if (st?.isSymbolicLink()) throw fail(msg('Symlinks are not allowed',"不能使用符号链接"), 403);
 return st;
}
function uploadStat(path: string) {
 const st = rejectSymlink(path);
 if (st && !st.isFile()) throw fail(msg('Upload target is not a regular file',"上传目标必须是普通文件"), 403);
 return st;
}

/** The requester's own files: resumable uploads, listing, download, delete. */
export function fileRoutes(app: any) {
 // Direct uploads (no Herald run): resumable chunks appended to <path>.part, verified by SHA-256 at the end.
 // ?<target>=<id> (an extension's upload target, e.g. a remote target): the file is staged on the server only until it has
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
  const {abs, rel} = inWorkspace(u, stagePath(req.query), false, req.query.space);
  const partSt = uploadStat(abs + '.part');
  const fileSt = uploadStat(abs);
  return {
   path: '/workspace/' + rel,
   partial: partSt ? partSt.size : 0,
   exists: fileSt ? fileSt.size : null,
  };
 });
 app.put('/api/cli/upload', async (req: any) => {
  const u = cliUser(req);
  const box = findTarget(u, req.query);
  const dest = String(req.query?.path || '');
  if (box && !dest.startsWith('/')) throw fail(msg('With --{name} the destination must be an absolute path there','使用 --{name} 时必须指定目标的绝对路径',{name:box.name}), 400);
  const {base, abs, rel} = inWorkspace(u, stagePath(req.query), false, req.query.space);
  const visitor = tierOf(u) === 'visitor';
  if (visitor && (box || !/^\/?(workspace\/)?inbox\//.test(dest))) throw fail(msg('Visitors can only attach files to a question (herald ask -f)',"访客只能随提问附加文件，请运行 herald ask -f"), 403);

  const offset = Number(req.query?.offset), total = Number(req.query?.total);
  const chunk: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const validRange = Number.isSafeInteger(offset) && Number.isSafeInteger(total) && offset >= 0 && total >= 0 && offset + chunk.length <= total;
  if (!validRange) throw fail(msg('Bad offset/total',"上传偏移量或总大小无效"), 400);
  checkFileSize(u, total, !!box);

  const part = abs + '.part';
  const checkOffset = () => {
   inWorkspace(u, rel, false, req.query.space);
   const have = uploadStat(part)?.size || 0;
   uploadStat(abs);
   if (offset !== have) throw Object.assign(fail(msg('Resume from {offset}','请从 {offset} 字节处续传',{offset:have}), 409), {partial: have});
  };
  const writeChunk = () => {
   // Recheck after any quota scan. Only publish a fully written, regular file.
   checkOffset();
   mkdirSync(dirname(abs), {recursive: true, mode: 0o770});
   inWorkspace(u, rel, false, req.query.space);
   const flags = fsc.O_WRONLY | fsc.O_APPEND | O_NOFOLLOW | (fsc.O_NONBLOCK || 0) | (offset ? 0 : fsc.O_CREAT);
   const fd = openSync(part, flags, 0o660);
   const size = offset + chunk.length;
   try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw fail(msg('Upload target is not a regular file',"上传目标必须是普通文件"), 403);
    if (st.size !== offset) throw fail(msg('Upload changed. Resume from the current file size.',"上传状态已变化，请从当前文件大小处续传。"), 409);
    for (let pos = 0; pos < chunk.length;) {
     const n = writeSync(fd, chunk, pos, chunk.length - pos);
     if (!n) throw fail(msg('Upload write stalled. Retry to resume.',"文件写入停滞，请重试续传。"), 503);
     pos += n;
    }
    if (fstatSync(fd).size !== size) throw fail(msg('Upload size changed. Retry to resume.',"上传大小已变化，请重试续传。"), 409);
   } finally {
    closeSync(fd);
    invalidateDuCache(base);
   }
   if (size === total) {
    uploadStat(part);
    uploadStat(abs);
    renameSync(part, abs);
    chownUp(base, abs);
   }
   return size;
  };

  return withUploadLock(`file:${abs}`, async () => {
   if (u.role !== 'owner') checkOffset();
   const size = u.role === 'owner' ? writeChunk()
    : await writeWithinQuota(base, rel, offset, total, capOf(u), writeChunk);
   if (size < total) return {partial: size};
   const sha256 = offset === 0 && size === total
    ? createHash('sha256').update(chunk).digest('hex')
    : await sha256File(abs);
   if (box) {
    // The extension pushes the staged file to its target; the staged copy goes either way.
    let shown: string;
    try { shown = await uploadTargetOf(box.name)!.push(u, box.found, rel, dest); }
    finally { rmSync(abs, {force: true}); invalidateDuCache(base); }
    return {path: shown, size, sha256};
   }
   return {path: '/workspace/' + rel, size, sha256};
  });
 });
 app.delete('/api/cli/files', async (req: any) => {
  const u = cliUser(req), {base, abs, rel} = inWorkspace(u, req.query?.path);
  const target = rel.endsWith('.part') ? rel.slice(0, -5) : rel;
  return withUploadLock(`file:${join(base, target)}`, () => withQuotaLock(base, async () => {
   inWorkspace(u, rel);
   const st = rejectSymlink(abs);
   const part = rejectSymlink(abs + '.part');
   if (!st && !part?.isFile()) throw fail(msg('File not found',"找不到文件"), 404);
   if (st?.isDirectory() && req.query?.recursive !== '1') throw fail(msg('That is a directory; use herald rm -r',"这是目录，请用 herald rm -r 删除"), 400);
   if (st) rmSync(abs, {recursive: st.isDirectory(), force: true});
   if (part?.isFile()) rmSync(abs + '.part', {force: true});
   releaseUpload(base, rel, st?.isDirectory());
   if (target !== rel && st?.isFile()) releaseUpload(base, target);
   invalidateDuCache(base);
   return {removed: '/workspace/' + rel};
  }));
 });

 const MAX_LISTED_ENTRIES = 500;
 app.get('/api/cli/files', async (req: any, reply: any) => {
  const u = cliUser(req);
  const raw = String(req.query?.path || '').trim();
  const clean = raw.replace(/^\/?(workspace\/?)?/, '').replace(/\/+$/, '');
  let real: string;
  if (!clean) {
   const base = ownWorkspace(u);
   try { real = realpathSync(base); } catch { throw fail(msg('Workspace unavailable',"工作区不可用"), 500); }
  } else {
   const {base, abs} = inWorkspace(u, raw, true);
   const realBase = realpathSync(base);
   try { real = realpathSync(abs); } catch { throw fail(msg('File not found',"找不到文件"), 404); }
   if (real !== realBase && !real.startsWith(realBase + '/')) throw fail(msg('Path outside your workspace',"路径超出你的工作区范围"), 403);
  }
  const st = lstatSync(real);
  if (st.isSymbolicLink()) throw fail(msg('Symlinks are not allowed',"不能使用符号链接"), 403);
  if (st.isDirectory()) {
   const entries = readdirSync(real, {withFileTypes: true})
    .filter(e => !e.name.startsWith('.') && !e.isSymbolicLink())
    .slice(0, MAX_LISTED_ENTRIES);
   return entries.map(e => {
    const s = lstatSync(join(real, e.name));
    return {name: e.name + (e.isDirectory() ? '/' : ''), size: e.isDirectory() ? null : s.size, modified: s.mtime.toISOString()};
   });
  }
  const fd = openSync(real, fsc.O_RDONLY | O_NOFOLLOW | (fsc.O_NONBLOCK || 0));
  let fst;
  try {
   fst = fstatSync(fd, {bigint: true});
   if (!fst.isFile()) throw fail(msg('Not a regular file',"请选择普通文件"), 403);
  } catch (e) {
   closeSync(fd);
   throw e;
  }
  // Identify the open file, including replacements and same-size rewrites.
  const size = Number(fst.size);
  const etag = '"' + createHash('sha256').update([fst.dev,fst.ino,fst.size,fst.mtimeNs,fst.ctimeNs].join(':')).digest('hex') + '"';
  reply.type('application/octet-stream').header('etag',etag).header('accept-ranges','bytes');
  // Older clients can have an unrelated .part. Only a matching validator allows an append.
  const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''));
  const partial = m && req.headers['if-range'] === etag && Number(m[1]) < size;
  const start = partial ? Number(m[1]) : 0;
  if (partial) reply.code(206).header('content-range', `bytes ${start}-${size - 1}/${size}`);
  return reply.header('content-length', size - start).send(createReadStream('', {fd, start, autoClose:true}));
 });
}
