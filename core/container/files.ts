// Files the server touches inside agent-writable folders, and where a task's folders are.
import {readFileSync, writeFileSync} from 'node:fs';
import {constants as fsc} from 'node:fs';
import {join} from 'node:path';
import {closeSync, fchmodSync, fchownSync, fstatSync, ftruncateSync, mkdirSync, openSync, readlinkSync, realpathSync, statSync} from 'node:fs';
import {hash, root} from '../store.ts';
import {taskFolders} from '../extensions.ts';


// ---------- files in agent-writable folders ----------
// The server runs as root, while /session and /workspace are writable by the agent, which can plant symlinks there.
// Whatever the server reads from or writes into those folders goes through a file descriptor whose real path is checked
// first, so a link can't point it at the master key, the database or another company's files.
const realOf=(fd:number)=>readlinkSync(`/proc/self/fd/${fd}`);
const within=(path:string,roots:string[])=>roots.some(r=>path===r||path.startsWith(r+'/'));
const realRoots=(roots:string[])=>roots.flatMap(r=>{try{return [realpathSync(r)];}catch{return [];}});

// Opens a regular file for reading if it really lies under one of `roots`. The caller closes the descriptor.
export function openFileIn(roots:string[],path:string){
 const fd=openSync(path,fsc.O_RDONLY|fsc.O_NONBLOCK);
 try{
  if(!within(realOf(fd),realRoots(roots)))throw new Error(`文件路径越界：${path}`);
  if(!fstatSync(fd).isFile())throw new Error(`不是普通文件：${path}`);
  return fd;
 }catch(e){closeSync(fd);throw e;}
}
export function readFileIn(roots:string[],path:string,maxBytes=30*1024*1024){
 const fd=openFileIn(roots,path);
 try{
  if(fstatSync(fd).size>maxBytes)throw new Error(`文件超过 ${Math.round(maxBytes/1048576)}MB：${path}`);
  return readFileSync(fd);
 }finally{closeSync(fd);}
}
// Creates base/rel one folder at a time (new folders belong to the agent); fails if any part is, or turns into, a link.
export function ensureDirIn(base:string,rel:string){
 let path=base,real=realpathSync(base);
 for(const part of rel.split('/').filter(Boolean)){
  if(part==='.'||part==='..')throw new Error('目录名无效');
  path=join(path,part);real=join(real,part);
  let created=true;try{mkdirSync(path,{mode:0o750});}catch(e:any){if(e.code!=='EEXIST')throw e;created=false;}
  const fd=openSync(path,fsc.O_RDONLY|fsc.O_DIRECTORY|fsc.O_NOFOLLOW);
  try{if(realOf(fd)!==real)throw new Error(`目录路径越界：${rel}`);if(created)fchownSync(fd,10001,10001);}finally{closeSync(fd);}
 }
 return {path,real};
}
// Writes base/rel as a file owned by the agent, refusing links.
export function writeFileIn(base:string,rel:string,data:Buffer|string){
 const parts=rel.split('/').filter(Boolean),name=parts.pop();if(!name||name==='.'||name==='..')throw new Error('文件名无效');
 const dir=ensureDirIn(base,parts.join('/'));
 const fd=openSync(join(dir.path,name),fsc.O_WRONLY|fsc.O_CREAT|fsc.O_NOFOLLOW|fsc.O_NONBLOCK,0o640);
 try{
  if(realOf(fd)!==join(dir.real,name)||!fstatSync(fd).isFile())throw new Error(`文件路径越界：${rel}`);
  ftruncateSync(fd,0);writeFileSync(fd,data);fchownSync(fd,10001,10001);fchmodSync(fd,0o640);
 }finally{closeSync(fd);}
}
// Host folders behind a task's /workspace and /session (extensions add their own folders through taskFolders).
// A friend's (guest scene) task sees only that person's own folder as /workspace.
export function workspaceOf(t:any){
 let o:any={};
 try{o=JSON.parse(t.origin||'{}');}catch{}
 if(t.space_id==='guest'&&o.cliUser)return join(root,'spaces','guest','workspace',String(o.cliUser));
 // A webhook's task (origin.platform 'hook', access/hook.ts) never sees its space's workspace: one folder per session.
 if(o.platform==='hook')return join(root,'spaces',t.space_id,'hooks',sessionKeyOf(t));
 return join(root,'spaces',t.space_id,'workspace');
}
export function taskRoots(t:any){return [workspaceOf(t),sessionHome(t),...taskFolders(t).map(f=>f.host)];}
/** Container path prefixes ("/x/") a task's files may come from, with their host folders. */
function taskMounts(t:any):[string,string][]{
 return [['/workspace/',workspaceOf(t)],['/session/',sessionHome(t)],...taskFolders(t).map(f=>[f.target+'/',f.host] as [string,string])];
}

// Container paths a task may attach, mapped to the host directories mounted at those paths.
export function attachmentsFor(t:any,list:any){
 if(list===undefined||list===null)return [];if(!Array.isArray(list)||list.length>9)throw new Error('files 最多 9 个');
 const mounts=taskMounts(t);
 const allowed=mounts.map(([c])=>c.slice(0,-1)).join('、');
 return list.map((p:any)=>{if(typeof p!=='string')throw new Error('文件路径无效');const m=mounts.find(([c])=>p.startsWith(c));if(!m)throw new Error(`只能附带 ${allowed} 下的文件：${p}`);
  const host=join(m[1],p.slice(m[0].length));let real:string;try{real=realpathSync(host);}catch{throw new Error(`文件不存在：${p}`);}
  if(!real.startsWith(realpathSync(m[1])+'/'))throw new Error(`文件路径越界：${p}`);const st=statSync(real);if(!st.isFile()||st.size>30*1024*1024||st.size===0)throw new Error(`文件为空、不是普通文件或超过 30MB：${p}`);
  return {path:real,name:p.split('/').pop()};});
}
export function sessionKeyOf(t:any){const origin=JSON.parse(t.origin||'{}');return t.session_key||(origin.chatId?hash(JSON.stringify([t.space_id,origin.platform,origin.appId,origin.chatId,origin.isPrivate,origin.globalGroup,t.mode])).slice(0,24):t.id);}
export const sessionHome=(t:any)=>join(root,'spaces',t.space_id,'sessions',sessionKeyOf(t));
