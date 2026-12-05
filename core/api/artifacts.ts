// Dashboard routes for a scene's workspace files. Paths never leave their base directory.
import {realpathSync, statSync, readdirSync, createReadStream, existsSync} from 'node:fs';
import {join, resolve, basename} from 'node:path';
import {db, root} from '../store.ts';

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

/** Resolves `path` inside `base` (following symlinks) or throws 404/403. */
function inside(base: string, path: string) {
 let target: string;
 try { target = realpathSync(resolve(base, path || '.')); } catch { throw fail('文件不存在', 404); }
 if (target !== base && !target.startsWith(base + '/')) throw fail('文件不属于当前空间', 403);
 return target;
}

function workspacePath(space: string, path: string) {
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(space)) throw fail('空间不存在', 404);
 const dir = join(root, 'spaces', space, 'workspace');
 if (!existsSync(dir)) throw fail('文件不存在', 404);
 return inside(realpathSync(dir), path);
}

function download(reply: any, file: string) {
 reply.header('Content-Type', 'application/octet-stream')
  .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(file))}`);
 return createReadStream(file);
}

export function artifactRoutes(app: any) {
 // Directory listing: directories first, then files by name. Symlinks are hidden.
 app.get('/api/files/:space', async (req: any) => {
  const dir = workspacePath(req.params.space, String(req.query.path || '.'));
  if (!statSync(dir).isDirectory()) throw fail('请选择目录', 400);
  return readdirSync(dir, {withFileTypes: true})
   .filter(f => !f.isSymbolicLink())
   .map(f => ({name: f.name, directory: f.isDirectory(), size: f.isFile() ? statSync(join(dir, f.name)).size : 0}))
   .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
 });

 app.get('/api/files/:space/download', async (req: any, reply: any) => {
  const file = workspacePath(req.params.space, String(req.query.path || ''));
  if (!statSync(file).isFile()) return reply.code(400).send({error: '请选择文件'});
  return download(reply, file);
 });
}
