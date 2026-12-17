// The requester's own files: resumable uploads (also to an extension's upload target, e.g. a sandbox), listing,
// download and delete. Part of the CLI server (server.ts).
import {createHash} from 'node:crypto';
import {mkdirSync, readdirSync, statSync, realpathSync, createReadStream, existsSync, openSync, writeSync, closeSync, renameSync, rmSync} from 'node:fs';
import {dirname} from 'node:path';
import {join} from 'node:path';
import {uploadTargetNames, uploadTargetOf} from '../../core/extensions.ts';
import {tierOf} from '../../core/access/index.ts';
import {GB, GUEST_FILE_CAP, MB, VISITOR_FILE_CAP, bigFileHint, capOf, chownUp, cliUser, duBytes, fail, inWorkspace, ownWorkspace, sha256File} from './accounts.ts';
/** The requester's own files: resumable uploads, listing, download, delete. */
export function fileRoutes(app: any) {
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
}
