import {authorizedWork} from '../access/authority.ts';
import {instanceShmDir} from '../store.ts';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm,chown,readdir,lstat,mkdir} from 'node:fs/promises';
import {closeSync,constants as fsc,existsSync,fchmodSync,fstatSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import {join,posix} from 'node:path';
import {tmpdir} from 'node:os';
import {credential,event,getSetting} from '../store.ts';
import {ensureDirIn,workspaceOf} from '../container/files.ts';
import {AGENT,OWNER,profile} from '../profile.mjs';
import {ownerApproved,ownerPrivateSeat,ownerSpoke,taint} from '../access/index.ts';
const exec=promisify(execFile);
const PROTECTED=/^(main|master|develop|release.*|prod.*|production|stable|gh-pages)$/i;
// Writes cover what a Developer does day to day: comments, branches, commits, tags, MRs, issue edits (labels/state), and
// starting/retrying/cancelling pipelines and jobs. Owner private seat / ownerDirectGithub additionally unlocks MR merge,
// approve/unapprove, rebase, and routine dev deletions (non-protected branches/tags and comments), while disaster-level
// actions (deleting/transferring/publishing repos, protected branch rules, members/tokens/variables/hooks) stay blocked.
const writable=[
 /^\/projects\/[^/]+\/(merge_requests|issues)\/\d+\/(notes|discussions)(\/[^/]+\/notes)?$/,
 /^\/projects\/[^/]+\/merge_requests$/,
 /^\/projects\/[^/]+\/merge_requests\/\d+$/,
 /^\/projects\/[^/]+\/repository\/(branches|commits|tags)$/,
 /^\/projects\/[^/]+\/issues$/,
 /^\/projects\/[^/]+\/issues\/\d+$/,
 /^\/projects\/[^/]+\/pipelines\/\d+\/(retry|cancel)$/,
 /^\/projects\/[^/]+\/jobs\/\d+\/(retry|cancel)$/,
 /^\/projects\/[^/]+\/pipeline$/,
];
const ownerDirectWritable=[
 /^\/projects\/[^/]+\/merge_requests\/\d+\/(merge|approve|unapprove|rebase)$/,
];
const ownerDirectDeletable=[
 /^\/projects\/[^/]+\/repository\/branches\/.+$/,
 /^\/projects\/[^/]+\/repository\/tags\/.+$/,
 /^\/projects\/[^/]+\/(merge_requests|issues)\/\d+\/notes\/\d+$/,
 /^\/projects\/[^/]+\/(merge_requests|issues)\/\d+\/discussions\/[^/]+\/notes\/\d+$/,
];
const disasterPaths=/\/(variables|members|hooks|deploy_keys|access_tokens|protected_branches|protected_tags|share|transfer|push_rule|approval_rules)(\/|$)/;
const ENCODED_TRAVERSAL=/%(?:2e|5c)/i;

function gitlabNever(action:string,path:string,data:any):string|null{
 if(disasterPaths.test(path))return `成员权限、受保护分支规则、变量、webhook、密钥与仓库转移等由${OWNER}自己操作，${AGENT} 不执行`;
 if(/^\/projects\/[^/]+$/.test(path)&&action==='delete')return `删除仓库属于不可逆操作，由${OWNER}自己操作，${AGENT} 不执行`;
 if(/^\/projects\/[^/]+$/.test(path)&&action!=='get'&&(data?.visibility==='public'||data?.visibility==='internal')){
  return `修改仓库可见性（变成公开）由${OWNER}自己操作，${AGENT} 不执行`;
 }
 if(/^\/projects\/[^/]+\/archive$/.test(path)&&action!=='get')return `归档仓库由${OWNER}自己操作，${AGENT} 不执行`;
 if(action==='delete'&&/^\/projects\/[^/]+\/repository\/branches\/(.+)$/.test(path)){
  const branch=decodeURIComponent(path.split('/repository/branches/')[1]||'');
  if(PROTECTED.test(branch))return `不能删除默认或受保护分支（${branch}），由${OWNER}自己操作`;
 }
 return null;
}

/** Validates and normalizes a GitLab API path before policy checks (exported for tests).
 *  Allows `%2F` (case-insensitive) strictly inside the `:id` segment of `/projects/<ns%2Frepo>/...`. */
export function normalizeGitlabPath(raw:string):string{
 const p=String(raw||'');
 if(!p.startsWith('/')||p.length>500||p.includes('?')||p.includes('\0')||p.includes('\\')||p.includes('..')||ENCODED_TRAVERSAL.test(p)){
  throw Object.assign(new Error('path 应为 /projects/... 形式的 API 路径，禁止编码绕过或路径穿越'),{statusCode:400});
 }
 const projMatch=p.match(/^\/projects\/([^/]+)(\/.*)?$/);
 if(projMatch){
  const idRaw=projMatch[1],restRaw=projMatch[2]||'';
  if(/%2f/i.test(restRaw)){
   throw Object.assign(new Error('path 仅允许在 /projects/<id> 段内使用 %2F'),{statusCode:400});
  }
  let idDecoded:string;
  try{idDecoded=decodeURIComponent(idRaw);}catch{throw Object.assign(new Error('path URL 编码无效'),{statusCode:400});}
  if(!idDecoded||idDecoded.includes('\0')||idDecoded.includes('\\')||idDecoded.includes('?')||/%(?:2e|2f|5c)/i.test(idDecoded)){
   throw Object.assign(new Error('path 项目标识包含非法字符'),{statusCode:400});
  }
  const idParts=idDecoded.split('/');
  if(idParts.some(s=>!s||s==='.'||s==='..'||!/^[\w.-]+$/.test(s))){
   throw Object.assign(new Error('path 项目标识段无效'),{statusCode:400});
  }
  const normId=idParts.map(s=>encodeURIComponent(s)).join('%2F');
  let normRest='';
  if(restRaw){
   let restDecoded:string;
   try{restDecoded=decodeURIComponent(restRaw);}catch{throw Object.assign(new Error('path URL 编码无效'),{statusCode:400});}
   if(restDecoded.includes('\0')||restDecoded.includes('\\')||restDecoded.includes('..')||restDecoded.includes('?')||/%(?:2e|2f|5c)/i.test(restDecoded)){
    throw Object.assign(new Error('path 包含非法路径段'),{statusCode:400});
   }
   normRest=posix.normalize(restDecoded);
   if(!normRest.startsWith('/')||normRest.includes('..'))throw Object.assign(new Error('path 规范化后非法'),{statusCode:400});
  }
  return `/projects/${normId}${normRest}`;
 }
 if(/%2f/i.test(p)){
  throw Object.assign(new Error('path 仅允许在 /projects/<id> 段内使用 %2F'),{statusCode:400});
 }
 let decoded:string;
 try{decoded=decodeURIComponent(p);}catch{throw Object.assign(new Error('path URL 编码无效'),{statusCode:400});}
 if(decoded.includes('\0')||decoded.includes('\\')||decoded.includes('..')||decoded.includes('?')||/%(?:2e|2f|5c)/i.test(decoded)){
  throw Object.assign(new Error('path 包含非法路径段'),{statusCode:400});
 }
 const norm=posix.normalize(decoded);
 if(!norm.startsWith('/')||norm.includes('..'))throw Object.assign(new Error('path 规范化后非法'),{statusCode:400});
 return norm;
}

/** Validates an archive directory name (rejects empty, `.`, `..`, and path separators). */
export function safeArchiveName(rawName:any,fallbackPath:string,sha?:any):string{
 const base=String(rawName??(fallbackPath.split('/')[2]||'repo'));
 if(!base||base==='.'||base==='..'||/[\\/\0]/.test(base)){
  throw Object.assign(new Error('archive name 无效（禁止空、.、.. 或路径分隔符）'),{statusCode:400});
 }
 const cleanBase=base.replace(/[^\w.-]/g,'_').slice(0,80);
 if(!cleanBase||cleanBase==='.'||cleanBase==='..'||cleanBase.startsWith('..')){
  throw Object.assign(new Error('archive name 无效'),{statusCode:400});
 }
 const cleanSha=sha?'-'+String(sha).replace(/[^\w.-]/g,'').slice(0,40):'';
 const full=cleanBase+cleanSha;
 if(!full||full==='.'||full==='..'||/[\\/\0]/.test(full)){
  throw Object.assign(new Error('archive name 无效'),{statusCode:400});
 }
 return full;
}

/** Checks tar listing lines for unsafe entry types (symlinks, hardlinks, devices, FIFOs) or traversal paths. */
export function assertSafeTarListing(namesOut:string,verboseOut:string){
 for(const line of namesOut.split(/\r?\n/)){
  if(!line)continue;
  if(line.startsWith('/')||line.includes('\0')||line.split('/').some(s=>s==='..')){
   throw Object.assign(new Error(`压缩包包含不安全路径：${line.slice(0,120)}`),{statusCode:400});
  }
 }
 for(const line of verboseOut.split(/\r?\n/)){
  if(!line)continue;
  const type=line[0];
  if(type!=='-'&&type!=='d'){
   throw Object.assign(new Error(`压缩包包含不允许的条目类型（${type}）：${line.slice(0,120)}`),{statusCode:400});
  }
 }
}

async function copyRegularTree(srcDir:string,dstDir:string){
 const dstSt=await lstat(dstDir);
 if(dstSt.isSymbolicLink()||!dstSt.isDirectory())throw Object.assign(new Error('目标目录不是普通目录'),{statusCode:400});
 const entries=await readdir(srcDir);
 for(const e of entries){
  const s=join(srcDir,e),d=join(dstDir,e);
  const st=await lstat(s);
  if(st.isSymbolicLink())throw Object.assign(new Error(`压缩包解压后出现符号链接：${e}`),{statusCode:400});
  if(st.isDirectory()){
   try{await mkdir(d,{mode:0o750});}catch(err:any){if(err?.code!=='EEXIST')throw err;}
   const dirFd=openSync(d,fsc.O_RDONLY|fsc.O_DIRECTORY|(fsc.O_NOFOLLOW||0));
   closeSync(dirFd);
   await copyRegularTree(s,d);
  }else if(st.isFile()){
   const inFd=openSync(s,fsc.O_RDONLY|(fsc.O_NOFOLLOW||0));
   let outFd=-1;
   try{
    if(!fstatSync(inFd).isFile())throw Object.assign(new Error(`不是普通文件：${e}`),{statusCode:400});
    const data=readFileSync(inFd);
    outFd=openSync(d,fsc.O_WRONLY|fsc.O_CREAT|fsc.O_TRUNC|(fsc.O_NOFOLLOW||0)|fsc.O_NONBLOCK,0o640);
    if(!fstatSync(outFd).isFile())throw Object.assign(new Error(`目标不是普通文件：${e}`),{statusCode:400});
    writeFileSync(outFd,data);
    fchmodSync(outFd,0o640);
   }finally{
    closeSync(inFd);
    if(outFd>=0)closeSync(outFd);
   }
  }
 }
}

export async function gitlabTool(w:any,b:any){
 const space=w.space_id==='private'?String(b.spaceId||JSON.parse(w.task.origin).configSpace||''):w.space_id;const c=credential(space,'gitlab');
 if(!c?.enabled)throw Object.assign(new Error('该空间尚未在看板配置 GitLab（地址、个人访问令牌和可选代理）'),{statusCode:409});
 const action=String(b.action||'get').toLowerCase();
 if(!['get','post','put','patch','delete','archive'].includes(action)){
  throw Object.assign(new Error('action 只能是 get、post、put、patch、delete、archive'),{statusCode:400});
 }
 const path=normalizeGitlabPath(b.path);
 const reqData=b.data&&typeof b.data==='object'?b.data:{};
 const no=gitlabNever(action,path,reqData);
 if(no)throw Object.assign(new Error(no),{statusCode:403});
 const write=['post','put','patch','delete'].includes(action);
 const ownerDirect=(ownerSpoke(w.task)||ownerApproved(w.task))&&(ownerPrivateSeat(w.task)||getSetting('ownerDirectGithub',true)!==false);
 if(write&&(!authorizedWork(w.task)))throw Object.assign(new Error('GitLab 写操作只在已授权工作中执行'),{statusCode:403});
 if(action==='delete'){
  if(!ownerDirectDeletable.some(r=>r.test(path)))throw Object.assign(new Error(`该 GitLab 删除路径未开放（仅允许删非保护分支/tag、MR/Issue 评论），高危删除请${OWNER}自己操作`),{statusCode:403});
  if(!ownerDirect)throw Object.assign(new Error(`GitLab 删除操作需要${OWNER}私人座位或开启 ownerDirectGithub`),{statusCode:403});
  event('gitlab',`本人任务执行 GitLab 删除：DELETE ${path}`,w.space_id,w.task_id);
 }else if(write){
  const isOwnerOp=ownerDirectWritable.some(r=>r.test(path));
  if(isOwnerOp){
   if(!ownerDirect)throw Object.assign(new Error(`合并、审批 MR 等操作需要${OWNER}本人任务（私人座位或开启 ownerDirectGithub）`),{statusCode:403});
   event('gitlab',`本人任务直通 GitLab：${action.toUpperCase()} ${path}`,w.space_id,w.task_id);
  }else if(!writable.some(r=>r.test(path))){
   throw Object.assign(new Error('该写入路径未开放：可评论、开分支、提交、创建或更新 MR/Issue（含标签、状态），触发/重跑/取消流水线与作业；本人任务还可合并/审批 MR 与删除非保护分支或评论'),{statusCode:403});
  }
 }
 if(action==='archive'&&(!authorizedWork(w.task)))throw Object.assign(new Error('下载仓库到工作目录需要已授权工作'),{statusCode:403});
 taint(w.task_id,[space]);
 const query=b.query&&typeof b.query==='object'?'?'+new URLSearchParams(Object.entries(b.query).map(([k,v])=>[k,String(v)])).toString():'';
 const url=c.baseUrl.replace(/\/+$/,'')+'/api/v4'+path+(action==='archive'?'/repository/archive.tar.gz':'')+query;
 const tmpPrefix=existsSync('/dev/shm')?instanceShmDir('gitlab-'):join(tmpdir(),'herald-gitlab-');
 const dir=await mkdtemp(tmpPrefix);try{
  await writeFile(join(dir,'h'),`PRIVATE-TOKEN: ${c.token}\nContent-Type: application/json\n`,{mode:0o600});
  // An intranet GitLab (one of profile.network.intranetHosts) goes through the intranet proxy unless the connection sets its own.
  const host=String(c.baseUrl).replace(/^https?:\/\//,'').replace(/[:/].*$/,''),intranet=(profile.network.intranetHosts||[]).some((h:string)=>host===h||host.endsWith('.'+h));
  const proxy=c.proxy||(intranet&&profile.network.intranetProxy?String(profile.network.intranetProxy):'');
  const args=['-sS','--fail-with-body','--max-time',action==='archive'?'300':'60','-H','@'+join(dir,'h'),...(proxy?['--proxy',proxy]:[])];
  if(write){
   args.push('-X',action.toUpperCase());
   if(action!=='delete'||Object.keys(reqData).length>0){
    await writeFile(join(dir,'d'),JSON.stringify(reqData),{mode:0o600});
    args.push('--data-binary','@'+join(dir,'d'));
   }
  }
  if(action==='archive'){
   const name=safeArchiveName(b.name,path,b.query?.sha);
   const ws=workspaceOf(w.task);
   const {path:target}=ensureDirIn(ws,join('gitlab',name));
   const archiveFile=join(dir,'a.tgz');
   const extractDir=join(dir,'extract');
   await mkdir(extractDir,{mode:0o700});
   await exec('curl',[...args,'-o',archiveFile,url],{timeout:320000});
   const [{stdout:namesOut},{stdout:verboseOut}]=await Promise.all([
    exec('tar',['-tzf',archiveFile],{timeout:60000,maxBuffer:16*1024*1024}),
    exec('tar',['-tvzf',archiveFile],{timeout:60000,maxBuffer:16*1024*1024}),
   ]);
   assertSafeTarListing(namesOut,verboseOut);
   await exec('tar',['-xzf',archiveFile,'-C',extractDir,'--strip-components=1','--no-same-owner','--no-same-permissions'],{timeout:120000});
   await copyRegularTree(extractDir,target);
   await exec('chown',['-R','10001:10001',target]).catch(()=>chown(target,10001,10001));
   return {path:'/workspace/gitlab/'+name};
  }
  const r=await exec('curl',[...args,url],{timeout:70000,maxBuffer:4*1024*1024});let data:any;try{data=JSON.parse(r.stdout);}catch{data=r.stdout.slice(0,200000);}return {ok:true,data};
 }catch(e:any){if(e.statusCode)throw e;const text=String(e.stdout||e.stderr||e.message).split(c.token).join('[redacted]').slice(0,1500);throw Object.assign(new Error(/timed out|Connection|resolve/i.test(text)?`GitLab 网络不可达（${c.proxy?'经代理':'直连'}）：${text}`:`GitLab 返回错误：${text}`),{statusCode:502});}
 finally{await rm(dir,{recursive:true,force:true});}
}
