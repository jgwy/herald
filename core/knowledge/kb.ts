// Knowledge library: Markdown pages and attachments on disk (git-versioned), indexed in SQLite for search.
// Files are the source of truth; the documents table is the index the dashboard and tools read.
// Entry points: kbWrite (write/update/move a page, attach files), kbSync (re-index the disk),
// kbSearch / kbRead / kbOverview (scoped reads), kbDelete, kbMounts (container mounts); libRoot is the library directory.
import {mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync,lstatSync,statSync,copyFileSync,constants,renameSync,rmSync,unlinkSync,chownSync,chmodSync} from 'node:fs';
import {join,dirname,extname,relative} from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {AGENT} from '../profile.mjs';
import {DatabaseSync} from 'node:sqlite';
import {db, root, now, hash, event, getSetting, setSetting} from '../store.ts';
import {libraryScopes,readableScopes} from '../access/disclosure.ts';
export const libRoot=join(root,'library');

const docColumns=(db.prepare('PRAGMA table_info(documents)').all() as any[]).map(c=>c.name);
const ADDED_COLUMNS=[
 ['path','TEXT'],
 ['summary',"TEXT NOT NULL DEFAULT ''"],
 ['tags',"TEXT NOT NULL DEFAULT ''"],
 ['hash','TEXT'],
 ['kind',"TEXT NOT NULL DEFAULT 'page'"],
];
for(const [column,ddl] of ADDED_COLUMNS){
 if(!docColumns.includes(column))db.exec(`ALTER TABLE documents ADD COLUMN ${column} ${ddl}`);
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS documents_path ON documents(path) WHERE path IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(doc_id UNINDEXED,title,summary,tags,body,tokenize='trigram');`);

const TEXT=new Set([
 '.md','.txt','.csv','.tsv','.json','.yaml','.yml','.toml','.py','.ts','.tsx','.js','.mjs','.sh','.sql',
 '.html','.css','.go','.rs','.java','.c','.cpp','.h','.r','.ipynb','.tex','.bib',
]);
// Size limits: a page body, the slice of it the full-text index keeps, a text file we read for indexing, a page kbRead returns whole.
const MAX_PAGE_CHARS=400000;
const FTS_BODY_CHARS=400000;
const MAX_TEXT_FILE_BYTES=2*1024*1024;
const READ_BODY_CHARS=60000;
// Library files are owned root:CONTAINER_GID so task containers (uid/gid 10001) can read them through the group bit.
const CONTAINER_GID=10001;
const GIT_TIMEOUT_MS=20000;
const README='/README.md';

const scopes=libraryScopes;
const clean=(s:string)=>s.replace(/[^\w.\-一-龥]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)||'page';
const httpError=(message:string,statusCode:number)=>Object.assign(new Error(message),{statusCode});

function git(...args:string[]){
 return spawnSync('git',['-C',libRoot,...args],{stdio:['ignore','pipe','ignore'],encoding:'utf8',timeout:GIT_TIMEOUT_MS});
}
// A restored database can land on a freshly initialized library (.git, empty scopes and INDEX.md).
// A missing/mismatched scope marker can only be adopted if that scope still has indexed content on disk.
function ensure(requiredScopes:string[]){
 const known=getSetting('kbStoreId');
 const identity=known||randomUUID();
 const newMarkers:string[]=[];
 for(const scope of requiredScopes){
  const marker=join(libRoot,scope,'.kb-library-id');
  if(known&&existsSync(marker)&&readFileSync(marker,'utf8')===identity)continue;
  const entries=db.prepare('SELECT path FROM documents WHERE space_id=? AND path IS NOT NULL').iterate(scope);
  let indexed=false,found=false;
  for(const row of entries){
   indexed=true;
   if(existsSync(join(libRoot,String(row.path)))){found=true;break;}
  }
  if(indexed&&!found)throw new Error(`知识库 library/${scope} 缺失或为空，数据库仍有资料索引。请先从备份恢复 library/；索引已保留。`);
  newMarkers.push(marker);
 }
 mkdirSync(libRoot,{recursive:true,mode:0o755});
 if(!existsSync(join(libRoot,'.git'))){
  git('init','-q');
  git('config','user.name',AGENT);
  git('config','user.email','herald@localhost');
  writeFileSync(join(libRoot,'.gitignore'),'*/INDEX.md\n');
 }
 for(const marker of newMarkers){
  mkdirSync(dirname(marker),{recursive:true,mode:0o750});
  writeFileSync(marker,identity,{mode:0o600});
 }
 if(!known)setSetting('kbStoreId',identity);
}

// Splits YAML-ish front matter (key: value lines) from the body; the title falls back to the first `# ` heading.
function parse(text:string){
 const m=text.match(/^---\n([\s\S]*?)\n---\n?/);
 const meta:any={};
 if(m){
  for(const line of m[1].split('\n')){
   const i=line.indexOf(':');
   if(i>0)meta[line.slice(0,i).trim()]=line.slice(i+1).trim().replace(/^["']|["']$/g,'');
  }
 }
 const body=m?text.slice(m[0].length):text;
 return {meta,body,title:meta.title||(body.match(/^#\s+(.+)$/m)?.[1]||'').trim()};
}
const one=(s:any)=>String(s||'').replace(/\s*\n\s*/g,' ').trim();
function render(p:{id:string,title:string,summary:string,tags:string,source:string,body:string}){
 return `---\nid: ${p.id}\ntitle: ${one(p.title)}\nsummary: ${one(p.summary)}\ntags: ${one(p.tags)}\nsource: ${one(p.source)}\nupdated: ${now()}\n---\n\n${p.body.trim()}\n`;
}

const UPSERT_DOCUMENT='INSERT INTO documents(id,space_id,title,body,source,version,updated,path,summary,tags,hash,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id,title=excluded.title,body=excluded.body,source=excluded.source,version=excluded.version,updated=excluded.updated,path=excluded.path,summary=excluded.summary,tags=excluded.tags,hash=excluded.hash,kind=excluded.kind';

function index(row:{id:string,scope:string,path:string,title:string,summary:string,tags:string,body:string,source:string,kind:string,hash:string},versioned=true){
 const old:any=db.prepare('SELECT version,body FROM documents WHERE id=?').get(row.id);
 const version=(old?.version||0)+(old&&old.body===row.body?0:1)||1;
 db.prepare(UPSERT_DOCUMENT)
  .run(row.id,row.scope,row.title,row.body,row.source,version,now(),row.path,row.summary,row.tags,row.hash,row.kind);
 if(versioned&&row.kind==='page'&&(!old||old.body!==row.body)){
  db.prepare('INSERT OR REPLACE INTO document_versions VALUES(?,?,?,?,?,?)').run(row.id,version,row.title,row.body,row.source,now());
 }
 db.prepare('DELETE FROM kb_fts WHERE doc_id=?').run(row.id);
 db.prepare('INSERT INTO kb_fts(doc_id,title,summary,tags,body) VALUES(?,?,?,?,?)')
  .run(row.id,row.title,row.summary,row.tags+' '+row.path,row.body.slice(0,FTS_BODY_CHARS));
 return version;
}

// One generated table of contents per scope, for humans and for `cat /library/<scope>/INDEX.md`.
function indexContents(scope:string){
 const all=db.prepare("SELECT path,title,summary FROM documents WHERE space_id=? AND path IS NOT NULL ORDER BY path").all(scope) as any[];
 // Count descendants while walking each page's ancestors, including nested bundles and assets.
 const counts=new Map<string,number>();
 for(const row of all){
  if(/\/README\.md$/i.test(row.path))counts.set(row.path.slice(0,-README.length),0);
 }
 const rows=all.filter(row=>{
  let visible=true;
  for(let dir=dirname(row.path);dir!=='.';dir=dirname(dir)){
   const count=counts.get(dir);
   if(count===undefined||row.path===dir+README)continue;
   counts.set(dir,count+1);
   if(dir!==scope)visible=false;
  }
  return visible;
 });
 const groups=new Map<string,string[]>();
 for(const r of rows){
  const n=r.path.endsWith(README)?counts.get(dirname(r.path)):0;
  if(n)r.summary=`${r.summary?r.summary+' ':''}（目录入口，另含 ${n} 项）`;
  const rel=r.path.slice(scope.length+1),top=rel.includes('/')?rel.split('/')[0]:'(根目录)';
  if(!groups.has(top))groups.set(top,[]);
  groups.get(top)!.push(`- [${r.title}](${rel})${r.summary?' — '+r.summary:''}${r.kind==='asset'?'（附件）':''}`);
 }
 const sections=[...groups].map(([g,l])=>`## ${g}\n\n${l.join('\n')}`).join('\n\n');
 return `# ${scope} 知识库目录\n\n自动生成，共 ${rows.length} 项。\n\n`+sections+'\n';
}

// Files are visible outside SQLite. Before changing a file, save its original contents and
// atomically publish the undo record in control/. The commit marker travels with the SQLite edits.
const editDir=join(root,'control','kb-edit');
const manifest=join(editDir,'manifest.json');
type FileEdit={id:string,files:{path:string,existed:boolean}[]};
type ChangeFile=(path:string,content:string|Buffer|null)=>void;
const editTemp=(path:string,id:string)=>join(dirname(path),'.kb-'+id+'.tmp');

// File recovery and git share a process-safe library lock. Slow git commands never hold the control DB write lock.
const lockPath=join(root,'control','kb-lock.sqlite');
const libraryLock=new DatabaseSync(lockPath);
libraryLock.exec('PRAGMA busy_timeout=60000');
function locked<T>(connection:DatabaseSync,run:()=>T){
 connection.exec('BEGIN IMMEDIATE');
 try{
  const result=run();
  connection.exec('COMMIT');
  return result;
 }catch(error){
  connection.exec('ROLLBACK');
  throw error;
 }
}

// Persist the start of every possible file change before doing it. A rollback can still
// have exposed temporary contents to tar, so its generation must survive the rollback.
function updateLibrary<T>(run:()=>T){
 return locked(libraryLock,()=>{
  setSetting('kbBackupGeneration',randomUUID());
  return run();
 });
}

// Sample before SQLite backup starts and after tar exits. A busy writer or a recovery
// uncommitted journal makes the sample unusable. A committed edit waiting for Git can be backed up.
function backupGeneration(){
 const probe=new DatabaseSync(lockPath);
 try{
  probe.exec('PRAGMA busy_timeout=0');
  return locked(probe,()=>{
   if(existsSync(manifest)){
    const edit:FileEdit=JSON.parse(readFileSync(manifest,'utf8'));
    if(edit.id!==getSetting('kbEditCommitted'))throw httpError('知识库有中断的写入，待恢复后请重试备份',409);
   }
   return getSetting('kbBackupGeneration','');
  });
 }catch(e:any){
  if(e.errcode===5||e.errcode===6)throw httpError('知识库正在写入，请稍后重新备份',409);
  throw e;
 }finally{probe.close();}
}
export function verifyLibraryBackup(){
 const before=backupGeneration();
 return ()=>{
  if(backupGeneration()!==before)throw httpError('备份期间知识库发生变更，本次文件归档已取消，请重试',409);
 };
}

// Called with the library lock, before another writer or the disk indexer can see a partial edit.
function recoverEdit(){
 if(!existsSync(editDir))return true;
 if(existsSync(manifest)){
  const edit:FileEdit=JSON.parse(readFileSync(manifest,'utf8'));
  const committed=getSetting('kbEditCommitted')===edit.id;
  edit.files.forEach((f,i)=>{
   const path=join(libRoot,f.path),tmp=editTemp(path,edit.id);
   if(!committed){
    if(f.existed){
     copyFileSync(join(editDir,String(i)),tmp,constants.COPYFILE_FICLONE);
     renameSync(tmp,path);
    }else rmSync(path,{force:true});
   }
   rmSync(tmp,{force:true});
  });
  const touched=edit.files.map(f=>f.path);
  shareEditedPaths(touched);
  if(committed&&!recordRevision(getSetting('kbEditMessage','sync'),touched))return false;
  // All files now agree with SQLite. An interruption during cleanup can simply finish cleanup.
  unlinkSync(manifest);
 }
 rmSync(editDir,{recursive:true,force:true});
 return true;
}

function editLibrary<T>(requiredScopes:string[],apply:(change:ChangeFile)=>{result:T,message:string}){
 return updateLibrary(()=>{
  if(!recoverEdit())throw httpError('上一笔资料已保存，Git 历史仍待补记，请修复知识库 Git 后重试',503);
  ensure(requiredScopes);
  try{
   return locked(db,()=>{
    const edit:FileEdit={id:randomUUID(),files:[]};
    const change:ChangeFile=(path,content)=>{
     mkdirSync(dirname(path),{recursive:true});
     const rel=relative(libRoot,path);
     if(!edit.files.some(f=>f.path===rel)){
      mkdirSync(editDir,{recursive:true,mode:0o700});
      const existed=existsSync(path);
      if(existed)copyFileSync(path,join(editDir,String(edit.files.length)),constants.COPYFILE_FICLONE);
      edit.files.push({path:rel,existed});
      writeFileSync(manifest+'.tmp',JSON.stringify(edit),{mode:0o600});
      renameSync(manifest+'.tmp',manifest);
     }
     if(content===null)rmSync(path,{force:true});
     else{
      const tmp=editTemp(path,edit.id);
      writeFileSync(tmp,content,{mode:0o640});
      renameSync(tmp,path);
     }
    };
    const {result,message}=apply(change);
    if(edit.files.length){
     setSetting('kbEditCommitted',edit.id);
     setSetting('kbEditMessage',message);
    }
    return result;
   });
  }finally{
   // If the writer exits after COMMIT, the next sync or writer finishes permissions and history.
   recoverEdit();
  }
 });
}

function recordRevision(message:string,touched?:string[]){
 // Keep a committed edit's manifest until git accepts it. Reads remain available during a signing or disk failure.
 const pending=(action:string)=>{
  if(getSetting('kbGitError')!==action){
   setSetting('kbGitError',action);
   event('error',`知识库 Git ${action} 失败，资料仍在，下一次同步将重试`);
  }
  return false;
 };
 if(touched){
  const paths=[...touched,'.gitignore'];
  // ls-files honors deployment ignore rules, including the generated INDEX.md. Missing tracked paths are included.
  const list=git('--literal-pathspecs','ls-files','-z','--cached','--others','--exclude-standard','--',...paths);
  if(list.status!==0)return pending('ls-files');
  const staged=list.stdout.split('\0').filter(Boolean);
  if(staged.length&&git('update-index','--add','--remove','--',...staged).status!==0)return pending('update-index');
 }else if(git('add','-A','--','.',':(exclude,glob)**/.kb-*.tmp',':(exclude,glob)**/.kb-library-id').status!==0)return pending('add');
 // A quiet commit also exits nonzero when there was nothing to record.
 if(git('commit','-q','-m',message.slice(0,200)).status!==0&&git('diff','--cached','--quiet').status!==0)return pending('commit');
 if(getSetting('kbGitError'))setSetting('kbGitError',null);
 return true;
}

// Write or update a page; attachments are copied next to it under assets/.
export function kbWrite(p:{scope:string,id?:string,path?:string,move?:string,title?:string,summary?:string,tags?:string|string[],body?:string,append?:string,source?:string,files?:{path:string,name:string,data?:Buffer}[]},author=AGENT){
 if(!scopes().includes(p.scope))throw httpError('知识库范围不存在',400);
 return editLibrary([p.scope],change=>{
  let old:any=p.id?db.prepare('SELECT * FROM documents WHERE id=?').get(p.id):null;
  if(!p.id&&p.path){
   const rel=normalize(p.path,p.scope);
   old=db.prepare('SELECT * FROM documents WHERE path=?').get(`${p.scope}/${rel}`);
  }
  if(p.id&&!old)throw httpError('要更新的资料不存在',404);
  if(old&&old.space_id!==p.scope)throw httpError(`该页属于 ${old.space_id}，不能写到 ${p.scope}`,403);
  let title=(p.title||old?.title||'').trim();
  if(!title)throw httpError('缺少标题',400);
  // A new page titled like "dir/name" is taken as its path.
  if(!old&&!p.path&&/^[\w\u4e00-\u9fa5.-]+\/[^/]+$/.test(title)){
   p.path=title;
   title=title.split('/').pop()!;
  }
  const original=old?.path as string|undefined;
  let rel=original?original.slice(p.scope.length+1):normalize(p.path||`notes/${clean(title)}.md`,p.scope);
  if(old&&p.move)rel=normalize(p.move,p.scope);
  const path=`${p.scope}/${rel}`;
  const file=join(libRoot,path);
  if(path!==original&&(db.prepare('SELECT id FROM documents WHERE path=?').get(path)||existsSync(file))){
   throw httpError('目标路径已有页面，请先合并',409);
  }
  const id=old?.id||randomUUID();
  const files=p.files||[];
  const assetDir=join('assets',clean(rel.replace(/\.md$/,'')));
  const assets=files.map(f=>{
   const name=clean(f.name.replace(/(\.[\w]+)$/,''))+extname(f.name).toLowerCase();
   return join(assetDir,name);
  });
  let body=p.body!==undefined?p.body:(old?.body||'');
  if(p.append)body=(body.trim()+'\n\n'+p.append.trim()).trim();
  const missing=assets.filter(a=>!body.includes(a));
  if(missing.length){
   const up='../'.repeat(rel.split('/').length-1);
   body+='\n\n附件：\n'+missing.map(a=>`- [${a.split('/').pop()}](${up}${a})`).join('\n');
  }
  if(body.length>MAX_PAGE_CHARS)throw httpError('单页超过 40 万字，请拆分',400);
  const tags=Array.isArray(p.tags)?p.tags.join(', '):(p.tags??old?.tags??'');
  const summary=p.summary??old?.summary??'',source=p.source||old?.source||author;
  const text=render({id,title,summary,tags,source,body});
  files.forEach((f,i)=>{
   change(join(libRoot,p.scope,assets[i]),f.data??readFileSync(f.path));
   indexFile(p.scope,assets[i]);
  });
  change(file,text);
  const version=index({id,scope:p.scope,path,title,summary,tags,body,source,kind:'page',hash:hash(text)});
  if(original&&original!==path)change(join(libRoot,original),null);
  change(join(libRoot,p.scope,'INDEX.md'),indexContents(p.scope));
  event('knowledge',`${old?'更新':'新建'}知识：${title}`,p.scope==='shared'?null:p.scope);
  const result={id,version,path:`/library/${path}`,assets:assets.map(a=>`/library/${p.scope}/${a}`)};
  return {result,message:`${author}: ${title}`};
 });
}
function normalize(path:string,scope:string){
 let rel=String(path).replace(/^\/?library\//,'').replace(/^\/+/,'');
 if(rel.startsWith(scope+'/'))rel=rel.slice(scope.length+1);
 const parts=rel.split('/').filter(Boolean).map(clean);
 if(!parts.length||parts.some(x=>x==='..'||x.startsWith('.')))throw httpError('路径无效',400);
 let r=parts.join('/');
 if(!extname(r))r+='.md';
 if(r==='INDEX.md')throw httpError('INDEX.md 自动生成',400);
 return r;
}
function indexFile(scope:string,rel:string){
 const file=join(libRoot,scope,rel),ext=extname(rel).toLowerCase(),st=statSync(file);
 const text=TEXT.has(ext)&&st.size<=MAX_TEXT_FILE_BYTES?readFileSync(file,'utf8'):'';
 const h=hash(text||`${st.size}:${st.mtimeMs}`),path=`${scope}/${rel}`;
 const old:any=db.prepare('SELECT id,hash FROM documents WHERE path=?').get(path);
 if(old?.hash===h)return;
 const update=()=>{
  if(ext==='.md'){
   const {meta,body,title}=parse(text);
   // Keep the front-matter id unless another path already uses it.
   const id=old?.id||(meta.id&&!db.prepare('SELECT id FROM documents WHERE id=? AND path!=?').get(meta.id,path)?meta.id:randomUUID());
   index({id,scope,path,title:title||rel,summary:meta.summary||'',tags:meta.tags||'',body,source:meta.source||'文件',kind:'page',hash:h});
  }
  else{
   const name=rel.split('/').pop()!,folders=rel.split('/').slice(0,-1).join(' ');
   index({id:old?.id||randomUUID(),scope,path,title:name,summary:'',tags:folders,body:text,source:'文件',kind:'asset',hash:h},false);
  }
 };
 if(db.isTransaction)update();
 else locked(db,update);
}

// Picks up files added or edited outside the agent and removes deleted ones.
// The library is mounted read-only into task containers (uid/gid 10001): group-readable, never world-readable.
// Which scopes a task sees is decided by kbMounts, not by file modes.
function sharePath(path:string){
 const st=lstatSync(path,{throwIfNoEntry:false});
 if(!st||(!st.isDirectory()&&!st.isFile()))return;
 const mode=st.isDirectory()?0o750:0o640;
 if(st.uid!==0||st.gid!==CONTAINER_GID){
  try{chownSync(path,0,CONTAINER_GID);}catch{}
 }
 if((st.mode&0o7777)!==mode){
  try{chmodSync(path,mode);}catch{}
 }
}
function shareEditedPaths(paths:string[]){
 const touched=new Set<string>();
 for(const path of paths){
  for(let rel=path;rel!=='.'&&!touched.has(rel);rel=dirname(rel))touched.add(rel);
 }
 for(const rel of touched)sharePath(join(libRoot,rel));
}
export function kbSync(){
 updateLibrary(()=>{
  if(!recoverEdit())return;
  const available=scopes();
  ensure(available);
  const seen=new Set<string>();
  for(const scope of available){
   const base=join(libRoot,scope);
   sharePath(base);
   for(const f of readdirSync(base,{withFileTypes:true,recursive:true})){
    const path=join(f.parentPath,f.name);
    if(f.isFile()||f.isDirectory())sharePath(path);
    if(!f.isFile())continue;
    const rel=path.slice(base.length+1);
    if(rel==='INDEX.md'||rel.split('/').some(x=>x.startsWith('.')))continue;
    seen.add(`${scope}/${rel}`);
    try{indexFile(scope,rel);}catch{}
   }
  }
  locked(db,()=>{
   for(const r of db.prepare('SELECT id,path FROM documents WHERE path IS NOT NULL').all() as any[]){
    if(!seen.has(r.path)){
     db.prepare('DELETE FROM documents WHERE id=?').run(r.id);
     db.prepare('DELETE FROM kb_fts WHERE doc_id=?').run(r.id);
    }
   }
  });
  for(const scope of available){
   const path=join(libRoot,scope,'INDEX.md');
   writeFileSync(path,indexContents(scope),{mode:0o640});
   sharePath(path);
  }
  recordRevision('sync');
 });
}
const MAX_SEARCH_TERMS=8;
const MIN_FTS_TERM_CHARS=3; // the trigram tokenizer cannot match shorter terms
export function kbSearch(space:string,q:string,limit=12,scope?:string){
 const allowed=readableScopes(space).filter(s=>!scope||s===scope);
 if(!allowed.length)return [];
 const marks=allowed.map(()=>'?').join(',');
 const fields='d.id,d.space_id scope,d.path,d.title,d.summary,d.tags,d.kind,d.updated,length(d.body) characters';
 if(!q.trim()){
  const recent=`SELECT ${fields} FROM documents d WHERE d.space_id IN (${marks}) AND d.path IS NOT NULL ORDER BY d.updated DESC LIMIT ?`;
  return (db.prepare(recent).all(...allowed,limit) as any[]).map(out);
 }
 const terms=q.trim().split(/\s+/).filter(Boolean).slice(0,MAX_SEARCH_TERMS);
 const long=terms.filter(t=>[...t].length>=MIN_FTS_TERM_CHARS);
 let rows:any[]=[];
 if(long.length)try{
  const match=long.map(t=>'"'+t.replace(/"/g,'""')+'"').join(' OR ');
  rows=db.prepare(`SELECT ${fields},snippet(kb_fts,4,'【','】','…',16) snippet FROM kb_fts JOIN documents d ON d.id=kb_fts.doc_id WHERE kb_fts MATCH ? AND d.space_id IN (${marks}) ORDER BY bm25(kb_fts,0,8,4,3,1) LIMIT ?`)
   .all(match,...allowed,limit) as any[];
 }catch{}
 // Top up with LIKE matches (short terms, or FTS found too few): any term counts, pages matching more terms (title
 // over summary/tags over body) first. Requiring all terms at once finds nothing for most questions.
 if(rows.length<limit){
  const hit=terms.map(()=>'(CASE WHEN d.title LIKE ? THEN 3 ELSE 0 END+CASE WHEN d.summary LIKE ? OR d.tags LIKE ? THEN 2 ELSE 0 END+CASE WHEN d.body LIKE ? THEN 1 ELSE 0 END)').join('+');
  const extra=db.prepare(`SELECT * FROM (SELECT ${fields},${hit} hits FROM documents d WHERE d.space_id IN (${marks}) AND d.path IS NOT NULL) WHERE hits>0 ORDER BY hits DESC,updated DESC LIMIT ?`)
   .all(...terms.flatMap(t=>Array(4).fill('%'+t+'%')),...allowed,limit) as any[];
  for(const r of extra)if(!rows.some(x=>x.id===r.id))rows.push(r);
 }
 return rows.slice(0,limit).map(out);
}
const out=(r:any)=>({...r,space_id:r.scope,path:'/library/'+r.path});
/**
 * A page by path as models write it: "/library/co-x/a.md", "co-x/a.md", or a path inside a scope ("projects/a.md"),
 * which is tried in the asked scope, the task's own, then the other readable ones.
 */
function documentByPath(space:string,raw:string,prefer?:string){
 const path=raw.trim().replace(/^\/+/,'').replace(/^library\//,'');
 const byPath=db.prepare('SELECT * FROM documents WHERE path=?');
 const exact=byPath.get(path);
 if(exact)return exact;
 const readable=readableScopes(space);
 const first=[prefer,space].filter((s):s is string=>!!s&&readable.includes(s));
 for(const scope of new Set([...first,...readable])){
  const row=byPath.get(`${scope}/${path}`);
  if(row)return row;
 }
 return null;
}
export function kbRead(space:string,input:{id?:string,path?:string},prefer?:string){
 const id=input.id?String(input.id).trim():'';
 let row:any=null;
 // An id with a "/" is a path put in the id field.
 if(id&&!id.includes('/'))row=db.prepare('SELECT * FROM documents WHERE id=?').get(id);
 const path=id.includes('/')?id:input.path;
 if(!row&&path)row=documentByPath(space,String(path),prefer);
 if(!row||!readableScopes(space).includes(row.space_id))throw httpError('资料不存在或无权读取（id 用检索结果里的 id；path 如 /library/<范围>/<路径>）',404);
 const body=row.body.length>READ_BODY_CHARS
  ?row.body.slice(0,READ_BODY_CHARS)+`\n\n…（共 ${row.body.length} 字，后文用 bash 读取 /library/${row.path}）`
  :row.body;
 return {
  id:row.id,scope:row.space_id,space_id:row.space_id,path:'/library/'+row.path,title:row.title,summary:row.summary,tags:row.tags,
  source:row.source,version:row.version,updated:row.updated,kind:row.kind,body,
 };
}
export function kbDelete(id:string,allowed:string[]){
 editLibrary(allowed,change=>{
  const row:any=db.prepare('SELECT path,space_id,title FROM documents WHERE id=?').get(id);
  if(!row?.path)throw httpError('资料不存在',404);
  if(!allowed.includes(row.space_id))throw httpError('无权删除该范围的资料',403);
  change(join(libRoot,row.path),null);
  db.prepare('DELETE FROM documents WHERE id=?').run(id);
  db.prepare('DELETE FROM kb_fts WHERE doc_id=?').run(id);
  change(join(libRoot,row.space_id,'INDEX.md'),indexContents(row.space_id));
  return {result:undefined,message:`删除：${row.title}`};
 });
}

// Mounts for a worker container: the readable scopes, read-only.
// The owner's private pages are mounted only where the task is already marked private (his DMs, the dashboard).
export function kbMounts(space:string,withPrivate:boolean){
 const visible=readableScopes(space).filter(s=>s!=='private'||withPrivate);
 updateLibrary(()=>{recoverEdit();ensure(visible);});
 return visible.flatMap(s=>['-v',`${join(libRoot,s)}:/library/${s}:ro`]);
}
// A folder with a README.md is a bundle (e.g. a project folder): listings show only its README, which links the rest.
function bundled(path:string,readmes:Set<string>){
 const parts=path.split('/');
 for(let i=parts.length-1;i>=2;i--){
  const dir=parts.slice(0,i).join('/');
  if(readmes.has(dir)&&path!==dir+README)return true;
 }
 return false;
}
function readmeDirs(){
 const rows=db.prepare("SELECT path FROM documents WHERE path LIKE '%/README.md'").all() as any[];
 return new Set(rows.map(r=>r.path.slice(0,-README.length)));
}
// Pages are fetched 8× over the limit because bundled pages are filtered out afterwards.
const OVERVIEW_OVERFETCH=8;
export function kbOverview(space:string,limit=60){
 const readmes=readmeDirs();
 const marks=readableScopes(space).map(()=>'?').join(',');
 const sql=`SELECT space_id scope,path,title,summary FROM documents WHERE kind='page' AND path IS NOT NULL AND space_id IN (${marks}) ORDER BY updated DESC LIMIT ?`;
 const rows=db.prepare(sql).all(...readableScopes(space),limit*OVERVIEW_OVERFETCH) as any[];
 return rows.filter(r=>!bundled(r.path,readmes)).slice(0,limit).map(out);
}
