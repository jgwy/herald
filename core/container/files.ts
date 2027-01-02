// Files the server touches inside agent-writable folders, and where a task's folders are.
import {readFileSync, writeFileSync} from 'node:fs';
import {constants as fsc} from 'node:fs';
import {join} from 'node:path';
import {closeSync, fchmodSync, fchownSync, fstatSync, ftruncateSync, mkdirSync, openSync, readlinkSync, realpathSync, statSync} from 'node:fs';
import {hash, root} from '../store.ts';
import {taskOrigin} from '../access/authority.ts';
import {taskFolders} from '../extensions.ts';


// ---------- files in agent-writable folders ----------
// The server runs as root, while /session and /workspace are writable by the agent, which can plant symlinks there.
// Whatever the server reads from or writes into those folders goes through a file descriptor whose real path is checked
// first, so a link can't point it at the master key, the database or another company's files.
const HAS_PROC_FD = process.platform === 'linux';
const realOf = (fd: number) => readlinkSync(`/proc/self/fd/${fd}`);
const within = (path: string, roots: string[]) => roots.some(r => path === r || path.startsWith(r + '/'));
const realRoots = (roots: string[]) => roots.flatMap(r => { try { return [realpathSync(r)]; } catch { return []; } });

/** Cross-platform check that `fd` resolves to `expected` (when given) or inside `roots`. */
function fdRealPath(fd: number, path: string): string {
 if (HAS_PROC_FD) return realOf(fd);
 // On macOS (no /proc/self/fd), verify the opened fd still matches the resolved path by dev+ino.
 const fst = fstatSync(fd);
 const resolved = realpathSync(path);
 const pst = statSync(resolved);
 if (fst.dev !== pst.dev || fst.ino !== pst.ino) throw new Error(`文件路径在打开期间发生变化：${path}`);
 return resolved;
}

// Opens a regular file for reading if it really lies under one of `roots`. The caller closes the descriptor.
export function openFileIn(roots: string[], path: string) {
 const fd = openSync(path, fsc.O_RDONLY | fsc.O_NONBLOCK);
 try {
  if (!within(fdRealPath(fd, path), realRoots(roots))) throw new Error(`文件路径越界：${path}`);
  if (!fstatSync(fd).isFile()) throw new Error(`不是普通文件：${path}`);
  return fd;
 } catch (e) { closeSync(fd); throw e; }
}
export function readFileIn(roots: string[], path: string, maxBytes = 30 * 1024 * 1024) {
 const fd = openFileIn(roots, path);
 try {
  if (fstatSync(fd).size > maxBytes) throw new Error(`文件超过 ${Math.round(maxBytes / 1048576)}MB：${path}`);
  return readFileSync(fd);
 } finally { closeSync(fd); }
}
// Creates base/rel one folder at a time (new folders belong to the agent); fails if any part is, or turns into, a link.
export function ensureDirIn(base: string, rel: string) {
 let path = base, real = realpathSync(base);
 for (const part of rel.split('/').filter(Boolean)) {
  if (part === '.' || part === '..') throw new Error('目录名无效');
  path = join(path, part); real = join(real, part);
  let created = true; try { mkdirSync(path, {mode: 0o750}); } catch (e: any) { if (e.code !== 'EEXIST') throw e; created = false; }
  const fd = openSync(path, fsc.O_RDONLY | fsc.O_DIRECTORY | (fsc.O_NOFOLLOW || 0));
  try { if (fdRealPath(fd, path) !== real) throw new Error(`目录路径越界：${rel}`); if (created && process.getuid?.() === 0) fchownSync(fd, 10001, 10001); } finally { closeSync(fd); }
 }
 return {path, real};
}
// Writes base/rel as a file owned by the agent, refusing links.
export function writeFileIn(base: string, rel: string, data: Buffer | string) {
 const parts = rel.split('/').filter(Boolean), name = parts.pop(); if (!name || name === '.' || name === '..') throw new Error('文件名无效');
 const dir = ensureDirIn(base, parts.join('/'));
 const target = join(dir.path, name);
 const fd = openSync(target, fsc.O_WRONLY | fsc.O_CREAT | (fsc.O_NOFOLLOW || 0) | fsc.O_NONBLOCK, 0o640);
 try {
  if (fdRealPath(fd, target) !== join(dir.real, name) || !fstatSync(fd).isFile()) throw new Error(`文件路径越界：${rel}`);
  ftruncateSync(fd, 0); writeFileSync(fd, data); if (process.getuid?.() === 0) fchownSync(fd, 10001, 10001); fchmodSync(fd, 0o640);
 } finally { closeSync(fd); }
}
// Host folders behind a task's /workspace and /session (extensions add their own folders through taskFolders).
// A friend's (guest scene) task sees only that person's own folder as /workspace.
/** The directory name is scoped by the authenticated account. Never use a UI-supplied
 * path or a display name as a host directory component. */
export function memberWorkspace(space:string, userId:string) {
 if (!userId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(space)) throw fileError('成员工作目录无效',403);
 return join(root,'spaces',space,'members',hash(userId),'workspace');
}
// Only these subdirectories are provisioned on demand. All mount and
// attachment paths must be resolved using the same scope.
export function scopedWorkspace(t:any, o=taskOrigin(t)): string | null {
 const base = join(root,'spaces',t.space_id);
 if (o.ownerAnswerId && (o.sharedThread || o.memberWorkspace || o.teamAdmission))
  return join(base,'answers',hash(String(o.ownerAnswerId)),'workspace');
 if (o.teamAdmission && o.isPrivate && !o.teamUserId) {
  const subject = hash(JSON.stringify([o.platform,o.appId,o.senderId]));
  return join(base,'contacts',subject,'workspace');
 }
 if (o.teamUserId && o.isPrivate) return memberWorkspace(t.space_id,o.teamUserId);
 if (o.platform === 'web' && o.sharedThread && o.webThread)
  return join(base,'threads',hash(String(o.webThread)),'workspace');
 if (o.platform === 'web' && o.memberWorkspace && !o.sharedThread) return memberWorkspace(t.space_id,o.userId);
 if (o.platform === 'hook') return join(base,'hooks',sessionKeyOf(t));
 return null;
}
export function workspaceOf(t:any) {
 const o = taskOrigin(t);
 const scoped = scopedWorkspace(t,o);
 if (scoped) return scoped;
 if (t.space_id === 'guest' && o.cliUser) return join(root,'spaces','guest','workspace',String(o.cliUser));
 return join(root,'spaces',t.space_id,'workspace');
}
export function taskRoots(t:any){return [workspaceOf(t),sessionHome(t),...taskFolders(t).map(f=>f.host)];}
/** Container path prefixes ("/x/") a task's files may come from, with their host folders. */
function taskMounts(t:any):[string,string][]{
 return [['/workspace/',workspaceOf(t)],['/session/',sessionHome(t)],...taskFolders(t).map(f=>[f.target+'/',f.host] as [string,string])];
}

const fileError=(message:string,statusCode:number)=>Object.assign(new Error(message),{statusCode});
// Container paths a task may attach, mapped to the host directories mounted at those paths.
export function attachmentsFor(t:any,list:any){
 if(list===undefined||list===null)return [];if(!Array.isArray(list)||list.length>9)throw fileError('files 最多 9 个',400);
 const mounts=taskMounts(t);
 const allowed=mounts.map(([c])=>c.slice(0,-1)).join('、');
 return list.map((p:any)=>{if(typeof p!=='string')throw fileError('文件路径无效',400);const m=mounts.find(([c])=>p.startsWith(c));if(!m)throw fileError(`只能附带 ${allowed} 下的文件：${p}（请先复制到 /workspace/ 再发送）`,400);
  const host=join(m[1],p.slice(m[0].length));let real:string;try{real=realpathSync(host);}catch{throw fileError(`文件不存在：${p}`,404);}
  if(!real.startsWith(realpathSync(m[1])+'/'))throw fileError(`文件路径越界：${p}`,403);const st=statSync(real);if(!st.isFile()||st.size>30*1024*1024||st.size===0)throw fileError(`文件为空、不是普通文件或超过 30MB：${p}`,400);
  return {path:real,name:p.split('/').pop()};});
}
/** Split requested attachments into inline files (<= inlineMaxBytes) and oversized files eligible for expiring links. */
export function resolveAttachments(t:any,list:any,inlineMaxBytes=30*1024*1024,tempMaxBytes=500*1024*1024){
 if(list===undefined||list===null)return {inline:[] as {path:string,name:string}[],oversized:[] as {path:string,name:string,size:number}[]};
 if(!Array.isArray(list)||list.length>9)throw fileError('files 最多 9 个',400);
 const mounts=taskMounts(t);
 const allowed=mounts.map(([c])=>c.slice(0,-1)).join('、');
 const inline:{path:string,name:string}[]=[],oversized:{path:string,name:string,size:number}[]=[];
 for(const p of list){
  if(typeof p!=='string')throw fileError('文件路径无效',400);
  const m=mounts.find(([c])=>p.startsWith(c));
  if(!m)throw fileError(`只能附带 ${allowed} 下的文件：${p}（请先复制到 /workspace/ 再发送）`,400);
  const host=join(m[1],p.slice(m[0].length));
  let real:string;try{real=realpathSync(host);}catch{throw fileError(`文件不存在：${p}`,404);}
  if(!real.startsWith(realpathSync(m[1])+'/'))throw fileError(`文件路径越界：${p}`,403);
  const st=statSync(real);
  if(!st.isFile()||st.size===0)throw fileError(`文件为空或不是普通文件：${p}`,400);
  if(st.size>tempMaxBytes)throw fileError(`文件超过临时下载链接上限（${Math.round(tempMaxBytes/1048576)}MB）：${p}`,400);
  const name=String(p.split('/').pop()||'file');
  if(st.size>inlineMaxBytes)oversized.push({path:real,name,size:st.size});
  else inline.push({path:real,name});
 }
 return {inline,oversized};
}
export function sessionKeyOf(t:any){const origin=JSON.parse(t.origin||'{}');return t.session_key||(origin.chatId?hash(JSON.stringify([t.space_id,origin.platform,origin.appId,origin.chatId,origin.isPrivate,origin.globalGroup,t.mode])).slice(0,24):t.id);}
export const sessionHome=(t:any)=>join(root,'spaces',t.space_id,'sessions',sessionKeyOf(t));
