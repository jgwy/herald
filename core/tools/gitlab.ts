import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm,mkdir,chown} from 'node:fs/promises';
import {join} from 'node:path';
import {credential, root} from '../store.ts';
import {AGENT, profile} from '../profile.mjs';
import {taint} from '../access/index.ts';
const exec=promisify(execFile);
// Writes cover what a Developer does day to day: comments, branches, commits, MRs, issue edits (labels/state), and
// starting/retrying/cancelling pipelines and jobs. Merging, approving, manual jobs (`play`, e.g. manual-online) and settings stay with people.
const writable=[/^\/projects\/[^/]+\/(merge_requests|issues)\/\d+\/(notes|discussions)(\/[^/]+\/notes)?$/,/^\/projects\/[^/]+\/merge_requests$/,/^\/projects\/[^/]+\/merge_requests\/\d+$/,/^\/projects\/[^/]+\/repository\/(branches|commits)$/,/^\/projects\/[^/]+\/issues$/,/^\/projects\/[^/]+\/issues\/\d+$/,/^\/projects\/[^/]+\/pipelines\/\d+\/(retry|cancel)$/,/^\/projects\/[^/]+\/jobs\/\d+\/(retry|cancel)$/,/^\/projects\/[^/]+\/pipeline$/];
const forbidden=/\/(merge|approve|unapprove|rebase|variables|members|hooks|deploy_keys|access_tokens|protected_branches|share)(\/|$)/;
export async function gitlabTool(w:any,b:any){
 const space=w.space_id==='private'?String(b.spaceId||JSON.parse(w.task.origin).configSpace||''):w.space_id;const c=credential(space,'gitlab');
 if(!c?.enabled)throw Object.assign(new Error('该空间尚未在看板配置 GitLab（地址、个人访问令牌和可选代理）'),{statusCode:409});
 const action=String(b.action||'get'),path=String(b.path||'');if(!path.startsWith('/')||path.includes('..')||path.length>500)throw Object.assign(new Error('path 应为 /projects/... 形式的 API 路径'),{statusCode:400});
 if(forbidden.test(path))throw Object.assign(new Error(`合并、审批与仓库设置由人决定，${AGENT} 不执行`),{statusCode:403});
 const write=['post','put'].includes(action);
 if(write&&(w.task.mode!=='work'||!w.task.approved))throw Object.assign(new Error('GitLab 写操作只在已授权工作中执行'),{statusCode:403});
 if(write&&!writable.some(r=>r.test(path.split('?')[0])))throw Object.assign(new Error('该写入路径未开放：可评论、开分支、提交、创建或更新 MR/Issue（含标签、状态），触发/重跑/取消流水线与作业'),{statusCode:403});
 if(action==='archive'&&w.task.mode!=='work')throw Object.assign(new Error('下载仓库到工作目录需要已授权工作'),{statusCode:403});
 taint(w.task_id,[space]);
 const query=b.query&&typeof b.query==='object'?'?'+new URLSearchParams(Object.entries(b.query).map(([k,v])=>[k,String(v)])).toString():'';
 const url=c.baseUrl.replace(/\/+$/,'')+'/api/v4'+path+(action==='archive'?'/repository/archive.tar.gz':'')+query;
 const dir=await mkdtemp('/dev/shm/herald-gitlab-');try{
  await writeFile(join(dir,'h'),`PRIVATE-TOKEN: ${c.token}\nContent-Type: application/json\n`,{mode:0o600});
  // An intranet GitLab (one of profile.network.intranetHosts) goes through the intranet proxy unless the connection sets its own.
  const host=String(c.baseUrl).replace(/^https?:\/\//,'').replace(/[:/].*$/,''),intranet=(profile.network.intranetHosts||[]).some((h:string)=>host===h||host.endsWith('.'+h));
  const proxy=c.proxy||(intranet&&profile.network.intranetProxy?String(profile.network.intranetProxy):'');
  const args=['-sS','--fail-with-body','--max-time',action==='archive'?'300':'60','-H','@'+join(dir,'h'),...(proxy?['--proxy',proxy]:[])];
  if(write){await writeFile(join(dir,'d'),JSON.stringify(b.data||{}),{mode:0o600});args.push('-X',action.toUpperCase(),'--data-binary','@'+join(dir,'d'));}
  if(action==='archive'){
   const name=String(b.name||path.split('/')[2]||'repo').replace(/[^\w.-]/g,'_').slice(0,80)+(b.query?.sha?'-'+String(b.query.sha).replace(/[^\w.-]/g,'').slice(0,40):'');
   const target=join(root,'spaces',w.space_id,'workspace','gitlab',name);await mkdir(target,{recursive:true,mode:0o750});
   await exec('curl',[...args,'-o',join(dir,'a.tgz'),url],{timeout:320000});await exec('tar',['-xzf',join(dir,'a.tgz'),'-C',target,'--strip-components=1','--no-same-owner']);await exec('chown',['-R','10001:10001',target]).catch(()=>chown(target,10001,10001));
   return {path:'/workspace/gitlab/'+name};
  }
  const r=await exec('curl',[...args,url],{timeout:70000,maxBuffer:4*1024*1024});let data:any;try{data=JSON.parse(r.stdout);}catch{data=r.stdout.slice(0,200000);}return {ok:true,data};
 }catch(e:any){const text=String(e.stdout||e.stderr||e.message).split(c.token).join('[redacted]').slice(0,1500);throw Object.assign(new Error(/timed out|Connection|resolve/i.test(text)?`GitLab 网络不可达（${c.proxy?'经代理':'直连'}）：${text}`:`GitLab 返回错误：${text}`),{statusCode:502});}
 finally{await rm(dir,{recursive:true,force:true});}
}
