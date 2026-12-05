// GitHub REST API with the owner's tokens: the fine-grained one (secrets/github-token) for the personal repositories of
// profile.github.account, an optional classic one (secrets/github-token-org) for the organisations he belongs to (see tokenFor).
// The token never leaves this process: the agent names a path, the broker adds the header.
// Permissions, enforced here whatever the agent asks for:
// - reads: everything for the owner's own requests; anyone else reads public repositories only.
// - normal writes (owner's approved work): issues, PRs, comments, reviews, labels, milestones, feature branches,
//   files on feature branches, releases, workflow runs, new repositories and gists.
// - sensitive writes need the owner's approval of that one operation (approvals.ts): merging a PR, approving a PR,
//   committing to / moving a default or release branch, editing CI workflows, repository settings and topics,
//   creating organisation repositories, forks, enabling or disabling workflows, GitHub Pages on other repositories,
//   making a repository Herald created public.
// - never, not even with approval (nothing here can delete or rewrite history): any DELETE, force-moving a branch,
//   archiving a repository, making one public (except repositories Herald created, with approval), deleting gist files, collaborators, members, teams, webhooks,
//   deploy keys, secrets, variables, branch protection, rulesets, transfers.
// - repositories Herald created itself (setting githubCreatedRepos) are its own to set up: settings, default branch,
//   CI files and Pages need no approval; only making one public asks the owner.
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {root, getSetting, setSetting} from '../store.ts';
import {requireApproval,fingerprint,clip} from '../access/approvals.ts';
import {profile,AGENT,OWNER} from '../profile.mjs';
import {ownerSpoke,memberWork,taskAudience,taskOrigin} from '../access/index.ts';

const TOKEN=join(root,'secrets','github-token');
// Organisations (profile.github.orgs): the owner's classic token (admin in his orgs), which the fine-grained token above
// cannot write to. Personal repositories (/repos/<account>/…, /user/…) keep the fine-grained one.
// secrets/github-token-org, else the older file name a deployment may still use (profile.github.orgTokenFile).
const ORG_TOKEN=['github-token-org',(profile.github as any).orgTokenFile].filter(Boolean).map(f=>join(root,'secrets',String(f))).find(f=>existsSync(f))||join(root,'secrets','github-token-org'),ACCOUNT=String(profile.github.account||'').toLowerCase();
function tokenFor(path:string){
 // Paths that name no account (/search/…, /users/…; not /user or /gists) go with the classic token too: the fine-grained one sees only the
 // personal repositories, so a search for an organisation's private repository would come back empty.
 const owner=path.match(/^\/(?:repos|orgs)\/([\w.-]+)(?:\/|$)/)?.[1]?.toLowerCase();
 const personal=owner?owner===ACCOUNT:/^\/(user|gists)(\/|$)/.test(path);
 return !personal&&existsSync(ORG_TOKEN)?readFileSync(ORG_TOKEN,'utf8').trim():readFileSync(TOKEN,'utf8').trim();
}
const API='https://api.github.com';
const R='/repos/[\\w.-]+/[\\w.-]+';
const re=(l:string[])=>l.map(s=>new RegExp('^'+s+'$'));
const writable=re([`${R}/topics`,`${R}/forks`,'/orgs/[\\w.-]+/repos',
 `${R}/issues`,`${R}/issues/\\d+`,`${R}/issues/\\d+/comments`,`${R}/issues/comments/\\d+`,`${R}/issues/\\d+/labels`,`${R}/issues/\\d+/assignees`,
 `${R}/labels`,`${R}/labels/[^/]+`,`${R}/milestones`,`${R}/milestones/\\d+`,
 `${R}/pulls`,`${R}/pulls/\\d+`,`${R}/pulls/\\d+/comments`,`${R}/pulls/comments/\\d+`,`${R}/pulls/\\d+/reviews`,`${R}/pulls/\\d+/reviews/\\d+/events`,
 `${R}/pulls/\\d+/requested_reviewers`,`${R}/pulls/\\d+/update-branch`,
 `${R}/git/refs`,`${R}/git/refs/heads/.+`,`${R}/contents/.+`,`${R}/releases`,`${R}/releases/\\d+`,
 `${R}/pages`,`${R}/pages/builds`,`${R}/actions/workflows/[\\w.-]+/dispatches`,`${R}/actions/runs/\\d+/(rerun|rerun-failed-jobs|cancel)`,
 '/user/repos','/gists','/gists/\\w+',
]);
// Writable only with the owner's approval of that one operation.
const sensitive=re([`${R}/pulls/\\d+/merge`,R,`${R}/actions/workflows/[\\w.-]+/(enable|disable)`]);
// So Herald can carry out the owner's GitHub work on its own: creating private repositories (personal or in his orgs),
// topics and forks need no approval, and repositories Herald created itself are its own to set up (default-branch
// commits, CI files) without per-operation approval. Deletion, force-push, visibility, archiving, merges and approvals
// of PRs in existing repositories keep their rules.
const createRepo=/^\/(user|orgs\/[\w.-]+)\/repos$/;
const ownRepos=()=>new Set<string>((getSetting('githubCreatedRepos',[]) as string[]).map(x=>x.toLowerCase()));
const forbidden=/\/(merges|collaborators|hooks|keys|secrets|variables|protection|rulesets|transfer|invitations|environments|vulnerability-alerts|lfs)(\/|$)/;
// Readable, never written: organisation profile and settings, members, teams, blocks, Actions permissions.
const readOnly=/\/(members|memberships|teams|outside_collaborators|blocks|interaction-limits|autolinks)(\/|$)|^\/orgs\/[\w.-]+$|\/actions\/permissions/;
const repoOf=(path:string)=>(path.match(/^\/repos\/([\w.-]+\/[\w.-]+)/)?.[1]||'').toLowerCase();
const goesPublic=(data:any)=>data?.private===false||data?.visibility==='public'||data?.visibility==='internal';
const PROTECTED=/^(main|master|develop|release.*|prod.*|production|stable|gh-pages)$/i;
const fail=(m:string,c=403)=>Object.assign(new Error(m),{statusCode:c});

// Adding people: invitations to an organisation, a team or a
// repository, each with the owner's approval of that one operation; never an owner/admin/maintain role, never removal.
const addPeople=[/^\/orgs\/[\w.-]+\/invitations$/,/^\/orgs\/[\w.-]+\/memberships\/[\w-]+$/,/^\/orgs\/[\w.-]+\/teams\/[\w.-]+\/memberships\/[\w-]+$/,new RegExp('^'+R+'/collaborators/[\\w-]+$')];
const isAddPeople=(action:string,path:string)=>(action==='post'||action==='put')&&addPeople.some(r=>r.test(path));
function addPeopleNever(data:any){
 const role=String(data?.role||'').toLowerCase(),perm=String(data?.permission||'').toLowerCase();
 if(['admin','owner','maintainer','billing_manager'].includes(role)||['admin','maintain'].includes(perm))return `不能授予管理员、维护者或账单权限，由${OWNER}自己操作`;
 return null;
}
/** Hard rules: what Herald never does on GitHub, approval or not. */
function never(action:string,path:string,data:any){
 if(isAddPeople(action,path))return addPeopleNever(data);
 if(forbidden.test(path)||(action!=='get'&&readOnly.test(path)))return `协作者、成员、团队、组织设置、webhook、密钥、变量、分支保护、仓库转移等由${OWNER}自己操作，${AGENT} 不执行`;
 if(new RegExp('^'+R+'$').test(path)&&action!=='get'){
  if(data?.archived===true)return `归档仓库由${OWNER}自己操作`;
  if(goesPublic(data)&&!ownRepos().has(repoOf(path)))return `修改仓库可见性（变成公开）由${OWNER}自己操作；只有 ${AGENT} 自己建的仓库可以在他批准后公开`;
 }
 if(/\/git\/refs\/.+/.test(path)&&data?.force===true)return `不能强制移动分支（会改写历史），${AGENT} 不执行`;
 if(/^\/gists\/\w+$/.test(path)&&data?.files&&Object.values(data.files).some(v=>v===null))return '不能删除 gist 里的文件';
 return null;
}
/** Sensitive writes: the kind of operation (op, what a standing grant `github:<op>` names) and a description for the
 *  approval request, or null for a normal write. */
const ask=(op:string,text:string)=>({op,text});
function sensitiveWrite(action:string,path:string,data:any){
 // Repositories Herald created are its own to set up: settings (default branch, description, homepage), Pages and the
 // default branch need no approval; making one public needs the owner's approval of that one operation (a demo he
 // asked to publish on Pages once stayed unpublished because Pages and the default branch were off limits).
 if(ownRepos().has(repoOf(path))&&!/\/pulls\/\d+\/merge$/.test(path)){
  if(new RegExp('^'+R+'$').test(path)&&goesPublic(data))return ask('public',`把 ${AGENT} 新建的仓库 ${repoOf(path)} 设为公开（${data?.visibility||'public'}）`);
  return null;
 }
 if(/\/pages(\/builds)?$/.test(path))return ask('pages',`为 ${repoOf(path)} 配置 GitHub Pages：${clip(JSON.stringify(data||{}),200)}`);
 if(isAddPeople(action,path)){
  const org=path.split('/')[2],who=data?.invitee_id?`用户 ID ${data.invitee_id}`:data?.email||path.split('/').pop();
  if(/\/invitations$/.test(path))return ask('invite',`邀请 ${who} 加入 GitHub 组织 ${org}（角色 ${data?.role||'direct_member'}${Array.isArray(data?.team_ids)&&data.team_ids.length?`，团队 ${data.team_ids.join(',')}`:''}）`);
  if(/\/teams\//.test(path))return ask('invite',`把 ${who} 加入组织 ${org} 的团队 ${path.split('/')[4]}（角色 ${data?.role||'member'}）`);
  if(/\/collaborators\//.test(path))return ask('invite',`邀请 ${who} 成为仓库 ${path.match(/^\/repos\/([\w.-]+\/[\w.-]+)/)?.[1]} 的协作者（权限 ${data?.permission||'push'}）`);
  return ask('invite',`把 ${who} 加入 GitHub 组织 ${org}（角色 ${data?.role||'member'}）`);
 }
 const repo=path.match(/^\/repos\/([\w.-]+\/[\w.-]+)/)?.[1]||'';
 if(/\/pulls\/\d+\/merge$/.test(path))return ask('merge',`合并 ${repo} 的 PR #${path.match(/pulls\/(\d+)/)?.[1]}（方式：${data?.merge_method||'merge'}）`);
 if(/\/pulls\/\d+\/reviews(\/\d+\/events)?$/.test(path)&&String(data?.event||'').toUpperCase()==='APPROVE')return ask('approve',`以你的账号批准（Approve）${repo} 的 PR #${path.match(/pulls\/(\d+)/)?.[1]}`);
 if(/\/contents\/\.github\/workflows\//.test(path))return ask('ci',`修改 ${repo} 的 CI 工作流文件 ${path.split('/contents/')[1]}（分支 ${data?.branch||'默认分支'}）`);
 if(/\/contents\/.+$/.test(path)&&(!data?.branch||PROTECTED.test(String(data.branch))))return ask('default-commit',`直接提交到 ${repo} 的${data?.branch?` ${data.branch} `:'默认'}分支：${path.split('/contents/')[1]}（说明：${clip(String(data?.message||''),120)}）`);
 if(/\/git\/refs$/.test(path)&&PROTECTED.test(String(data?.ref||'').replace(/^refs\/heads\//,'')))return ask('protected-branch',`在 ${repo} 创建受保护分支 ${data?.ref}`);
 if(/\/git\/refs\/heads\/.+/.test(path)&&PROTECTED.test(path.split('/git/refs/heads/')[1]))return ask('protected-branch',`移动 ${repo} 的 ${path.split('/git/refs/heads/')[1]} 分支到 ${String(data?.sha||'').slice(0,12)}`);
 if(sensitive.some(r=>r.test(path)))return ask('settings',`${action.toUpperCase()} ${path}：${clip(JSON.stringify(data||{}),400)}`);
 return null;
}

async function gh(token:string,method:string,url:string,data?:any){
 const r=await fetch(url,{method,headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'herald',...(data?{'Content-Type':'application/json'}:{})},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(60000)});
 const text=await r.text();let body:any;try{body=text?JSON.parse(text):null;}catch{body=text.slice(0,200000);}
 return {status:r.status,body,link:r.headers.get('link')||undefined};
}

// An organisation's private repositories are readable to its company's members wherever the owner turned member work on
// (profile.github.orgSpaces: {<org>: [space ids]}), in Q&A too; the owner's personal account stays his alone.
const ORG_SPACES:Record<string,string[]>=Object.fromEntries(Object.entries((profile.github as any).orgSpaces||{}).map(([k,v])=>[k.toLowerCase(),(v as string[])]));
function memberReadable(t:any,org:string){
 const spaces=ORG_SPACES[org.toLowerCase()];
 return !!spaces?.includes(t.space_id)&&taskAudience(t)==='member'&&memberWork(t.space_id,taskOrigin(t).chatId);
}
export async function githubTool(w:any,b:any){
 if(!existsSync(TOKEN))throw Object.assign(new Error('GitHub 令牌未配置'),{statusCode:409});
 const action=String(b.action||'get'),path=String(b.path||'');
 if(!['get','post','patch','put'].includes(action))throw fail(action==='delete'?`${AGENT} 不做任何 GitHub 删除操作（代码里写死），需要删除请${OWNER}自己操作`:'action 只能是 get、post、patch、put',action==='delete'?403:400);
 if(!path.startsWith('/')||path.includes('..')||path.length>500||path.includes('?'))throw Object.assign(new Error('path 为 /repos/<owner>/<仓库>/... 形式的 API 路径，查询参数放 query'),{statusCode:400});
 const owner=ownerSpoke(w.task),write=action!=='get',token=tokenFor(path),data=b.data&&typeof b.data==='object'?b.data:{};
 const no=never(action,path,data);if(no)throw fail(no);
 if(write){
  if(!owner)throw fail(`GitHub 写操作（${OWNER}的账号）只接受${OWNER}本人的请求`);
  if(w.task.mode!=='work'||!w.task.approved)throw fail('GitHub 写操作只在已授权工作中执行');
  const asked=sensitiveWrite(action,path,data);
  // A repository Herald created: its settings (PATCH /repos/:o/:r, default branch, homepage …) are writable too.
  const ownSettings=ownRepos().has(repoOf(path))&&new RegExp('^'+R+'$').test(path);
  if(!asked&&!ownSettings&&!writable.some(r=>r.test(path)))throw fail(`该写入路径未开放：可建/改 issue、PR、评论、review、标签、里程碑，开分支、在功能分支上改文件，发 release，触发/重跑/取消 Actions，新建仓库或 gist；邀请成员进组织/团队/仓库、合并 PR、改已有仓库的默认分支或设置、配置 Pages 等需要${OWNER}逐项批准；Herald 自己建的仓库可直接改设置、默认分支和 Pages，设为公开需批准`);
  if(asked)await requireApproval(w.task,'github',fingerprint({action,path,data}),`GitHub：${asked.text}`,undefined,{op:asked.op});
 }else if(!owner){
  // Not the owner: public repositories only, nothing under the account itself.
  const m=path.match(/^\/repos\/([\w.-]+)\/([\w.-]+)(\/|$)/);
  if(!m)throw fail(`非${OWNER}本人的请求只能读公开仓库（/repos/<owner>/<repo>/...）`);
  const meta=await gh(token,'GET',`${API}/repos/${m[1]}/${m[2]}`);
  if(meta.status!==200||meta.body?.private&&!memberReadable(w.task,m[1]))throw fail(`该仓库不公开：私有仓库只在${OWNER}本人的请求、或开启了成员办事的公司里读它自己组织的仓库`);
 }
 const query=b.query&&typeof b.query==='object'?'?'+new URLSearchParams(Object.entries(b.query).map(([k,v])=>[k,String(v)])).toString():'';
 try{
  // New repositories are always created private; one Herald created goes public only with the owner's approval (see sensitiveWrite).
  if(write&&action==='post'&&createRepo.test(path)){data.private=true;delete data.visibility;}
  const r=await gh(token,action.toUpperCase(),API+path+query,write?data:undefined);
  if(r.status<300&&createRepo.test(path)&&r.body?.full_name)setSetting('githubCreatedRepos',[...new Set([...(getSetting('githubCreatedRepos',[]) as string[]),String(r.body.full_name)])]);
  if(r.status>=400)throw Object.assign(new Error(`GitHub 返回 ${r.status}：${JSON.stringify(r.body).slice(0,1500)}`),{statusCode:502});
  return {ok:true,status:r.status,data:r.body,next:r.link?.match(/<([^>]+)>;\s*rel="next"/)?.[1]?.replace(API,'')};
 }catch(e:any){if(e.statusCode)throw e;throw Object.assign(new Error(`GitHub 网络错误：${String(e.message).split(token).join('[redacted]').slice(0,500)}`),{statusCode:502});}
}
