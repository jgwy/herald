// Git over SSH to the configured GitLab (profile.gitlab.host) and to GitHub. Task containers have no route out, so a
// forwarder on Herald's internal gateway (172.30.77.1:2222) connects to the GitLab host's port 22, through the intranet
// proxy (profile.network.intranetProxy, an HTTP CONNECT proxy) when the host is one of profile.network.intranetHosts.
// Each call runs in a throwaway helper container (herald-git: git + ssh, same uid as the agent so files stay
// its own) that mounts only this task's session and workspace; the SSH key enters that container alone,
// through stdin, into tmpfs — the agent never shares a container with it.
// Repository config cannot run code or redirect the remote.
import net from 'node:net';
import {execFile} from 'node:child_process';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {root} from '../store.ts';
import {sessionHome} from '../container/files.ts';
import {profile,OWNER} from '../profile.mjs';

const GATEWAY='172.30.77.1',PORT=2222,GITLAB=String(profile.gitlab.host||'').replace(/^https?:\/\//,'').replace(/[:/].*$/,''),TARGET=GITLAB+':22';
const inIntranet=(host:string)=>(profile.network.intranetHosts||[]).some((h:string)=>host===h||host.endsWith('.'+h));
const PROXY=(()=>{const p=String(profile.network.intranetProxy||'');if(!p||!inIntranet(GITLAB))return null;const u=new URL(/^\w+:\/\//.test(p)?p:'http://'+p);return {host:u.hostname,port:Number(u.port)||8080};})();
// GitHub is public: a second forwarder on the gateway connects straight to github.com:22.
const GITHUB_PORT=2223;
const HOSTS:Record<string,{keys:string,port:number,alias:string,label:string}>={
 gitlab:{keys:join(root,'secrets','gitlab-ssh'),port:PORT,alias:GITLAB,label:`git@${GITLAB}:`},
 github:{keys:join(root,'secrets','github-ssh'),port:GITHUB_PORT,alias:'github.com',label:'git@github.com:'},
};
// One git operation at a time per local repository (a second sync waits instead of writing alongside).
const locks=new Map<string,Promise<unknown>>();
const PROTECTED=/^(main|master|develop|release.*|prod.*|production|stable|hotfix.*)$/i;

export function startGitForwarder(){
 if(GITLAB){const server=net.createServer(client=>{
  if(!PROXY){const up=net.connect(22,GITLAB);client.pipe(up);up.pipe(client);const close=()=>{client.destroy();up.destroy();};up.on('error',close);client.on('error',close);up.setTimeout(30000,()=>{if(!up.bytesRead)close();});return;}
  const up=net.connect(PROXY.port,PROXY.host,()=>up.write(`CONNECT ${TARGET} HTTP/1.1\r\nHost: ${TARGET}\r\n\r\n`));
  let head=Buffer.alloc(0),open=false;
  up.on('data',(d:Buffer)=>{if(open)return;head=Buffer.concat([head,d]);const end=head.indexOf('\r\n\r\n');if(end<0)return;
   if(!/^HTTP\/1\.[01] 200/.test(head.subarray(0,end).toString())){client.destroy();up.destroy();return;}
   open=true;const rest=head.subarray(end+4);if(rest.length)client.write(rest);up.pipe(client);client.pipe(up);});
  const close=()=>{client.destroy();up.destroy();};up.on('error',close);client.on('error',close);up.on('close',()=>client.destroy());client.on('close',()=>up.destroy());
  up.setTimeout(30000,()=>{if(!open)close();});
 });
 server.on('error',()=>setTimeout(()=>startGitForwarder(),30000));
 server.listen(PORT,GATEWAY);}
 const gh=net.createServer(client=>{const up=net.connect(22,'github.com');client.pipe(up);up.pipe(client);const close=()=>{client.destroy();up.destroy();};up.on('error',close);client.on('error',close);up.setTimeout(30000,()=>{if(!up.bytesRead)close();});});
 gh.on('error',()=>{});gh.listen(GITHUB_PORT,GATEWAY);
}

export async function gitRemoteTool(w:any,b:any){
 const host=String(b.host||'gitlab');const H=HOSTS[host];if(!H)throw Object.assign(new Error('host 只能是 gitlab 或 github'),{statusCode:400});const KEYS=H.keys;
 if(host==='gitlab'&&!GITLAB)throw Object.assign(new Error('未配置 GitLab 主机（profile.gitlab.host）'),{statusCode:409});
 if(!existsSync(join(KEYS,'id_ed25519')))throw Object.assign(new Error(`${host==='github'?'GitHub':'GitLab'} SSH 密钥未配置`),{statusCode:409});
 const action=String(b.action||''),repo=String(b.repo||'').replace(/^\/+|\.git$/g,'');
 if(!['clone','sync','fetch','push','ls-remote'].includes(action))throw Object.assign(new Error('action 只能是 clone、sync、fetch、push、ls-remote'),{statusCode:400});
 if(!/^[\w.-]+(\/[\w.-]+)+$/.test(repo))throw Object.assign(new Error('repo 形如 group/project 或 group/sub/project'),{statusCode:400});
 const url=`ssh://git@${GATEWAY}:${H.port}/${repo}.git`;
 // sync keeps one long-lived copy per space under /workspace/repos; other actions default to the session.
 const dir=action==='sync'?`/workspace/repos/${repo}`:typeof b.dir==='string'?b.dir.replace(/\/+$/,''):`/session/git/${repo.split('/').pop()}`;
 if(!/^\/(session|workspace)(\/[\w.@+-]+)+$/.test(dir)||dir.includes('..'))throw Object.assign(new Error('dir 必须在 /session 或 /workspace 下'),{statusCode:400});
 if(action!=='sync'&&dir.startsWith('/workspace')&&w.task.mode!=='work')throw Object.assign(new Error('问答任务的 /workspace 只读，请用 /session 下的目录'),{statusCode:403});
 const ref=b.ref!==undefined?String(b.ref):'';if(ref&&!/^[\w./-]{1,200}$/.test(ref)||ref.includes('..'))throw Object.assign(new Error('ref 不合法'),{statusCode:400});
 const filter=b.filter?String(b.filter):'';if(filter&&!/^(blob:none|blob:limit=\d+[kmg]?|tree:0)$/.test(filter))throw Object.assign(new Error('filter 只支持 blob:none、blob:limit=<大小>、tree:0'),{statusCode:400});
 const paths=Array.isArray(b.paths)?b.paths.map(String):[];if(paths.length>50||paths.some((x:string)=>!/^[\w.@+/-]{1,200}$/.test(x)||x.includes('..')||x.startsWith('/')))throw Object.assign(new Error('paths 为仓库内的相对目录列表'),{statusCode:400});
 let cmd:string[]=[];
 if(action==='clone')cmd=['clone',...(b.depth?['--depth',String(Math.max(1,Math.min(10000,Number(b.depth)||1)))]:[]),...(ref?['--branch',ref]:[]),...(filter?[`--filter=${filter}`]:[]),...(paths.length?['--no-checkout']:[]),'--',url,dir];
 else if(action==='ls-remote')cmd=['ls-remote','--',url,...(ref?[ref]:[])];
 else if(action==='fetch')cmd=['-C',dir,'fetch','--',url,ref?`+refs/heads/${ref}:refs/remotes/origin/${ref}`:'+refs/heads/*:refs/remotes/origin/*'];
 else if(action==='push'){
  // Pushing uses the owner's identity: authorised work only, feature branches only, never forced.
  if(!(w.task.mode==='work'&&w.task.approved))throw Object.assign(new Error(`push 只在${OWNER}授权的工作中执行`),{statusCode:403});
  if(!ref||PROTECTED.test(ref))throw Object.assign(new Error('push 需要指定功能分支（ref），不能推送到 main/master/release/prod 等受保护分支；合并请走 MR'),{statusCode:403});
  cmd=['-C',dir,'push','--',url,`HEAD:refs/heads/${ref}`];
 }
 const tmp='/tmp/k';
 const ssh=`ssh -i ${tmp}/id -o IdentitiesOnly=yes -o UserKnownHostsFile=${tmp}/known_hosts -o HostKeyAlias=${H.alias} -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30`;
 // Command-scope config (GIT_CONFIG_*) outranks the repository's own for every git call in the helper:
 // no hooks, no fsmonitor, ssh transport only, our ssh command, no credential helpers.
 const forced:[string,string][]=[['core.hooksPath','/dev/null'],['core.fsmonitor',''],['protocol.allow','never'],['protocol.ssh.allow','always'],['safe.directory','*'],['core.sshCommand',ssh],['credential.helper','']];
 const env=['-e','HOME=/tmp','-e',`GIT_SSH_COMMAND=${ssh}`,'-e','GIT_CONFIG_GLOBAL=/dev/null','-e','GIT_CONFIG_NOSYSTEM=1','-e','GIT_TERMINAL_PROMPT=0','-e','GIT_ASKPASS=/bin/false','-e','SSH_ASKPASS=/bin/false','-e',`GIT_CONFIG_COUNT=${forced.length}`,...forced.flatMap(([k,v],n)=>['-e',`GIT_CONFIG_KEY_${n}=${k}`,'-e',`GIT_CONFIG_VALUE_${n}=${v}`]),
  '-e',`ACTION=${action}`,'-e',`URL=${url}`,'-e',`DEST=${dir}`,'-e',`REF=${ref}`,'-e',`PATHS=${paths.join('\n')}`];
 const key=readFileSync(join(KEYS,'id_ed25519'),'utf8'),hosts=existsSync(join(KEYS,'known_hosts'))?readFileSync(join(KEYS,'known_hosts'),'utf8'):'';
 const mounts=['-v',`${sessionHome(w.task)}:/session:rw`,'-v',`${join(root,'spaces',w.task.space_id,'workspace')}:/workspace:${w.task.mode==='work'||action==='sync'?'rw':'ro'}`];
 const script=`umask 077; mkdir -p ${tmp} && cat > ${tmp}/id && printf '%s' "$1" > ${tmp}/known_hosts && shift || exit 1
umask 002
if [ "$ACTION" = sync ]; then
 if [ -d "$DEST/.git" ]; then
  cd "$DEST" && git fetch --prune "$URL" '+refs/heads/*:refs/remotes/origin/*' || exit $?
  git remote set-head origin -a >/dev/null 2>&1; T=origin/HEAD; [ -n "$REF" ] && T="origin/$REF"
  git checkout -q -f --detach "$T" && git clean -fdq && echo "updated: $(git log -1 --format='%h %cd %s' --date=iso)"
 else
  mkdir -p "$(dirname "$DEST")" && git clone \${REF:+--branch "$REF"} -- "$URL" "$DEST" && cd "$DEST" && echo "cloned: $(git log -1 --format='%h %cd %s' --date=iso)"
 fi
 exit $?
fi
[ "$ACTION" = clone ] && mkdir -p "$(dirname "$DEST")"
git "$@" || exit $?
if [ "$ACTION" = clone ] && [ -n "$PATHS" ]; then cd "$DEST" && printf '%s\\n' "$PATHS" | git sparse-checkout set --cone --stdin && git checkout -q && echo "checked out: $(printf '%s ' $PATHS)"; fi`;
 const lockKey=action==='ls-remote'?null:`${host}:${w.task.space_id}:${dir.startsWith('/workspace')?'':sessionHome(w.task)}:${dir}`;
 const previous=lockKey?locks.get(lockKey):undefined;
 // --init so a timeout's SIGTERM actually ends git (sh as PID 1 would ignore it); a stuck container is removed by name.
 const name='herald-git-'+randomBytes(6).toString('hex');
 const exec1=()=>new Promise<{code:number,out:string}>(resolve=>{const p=execFile('docker',['run','--rm','-i','--init','--name',name,'--network','herald-internal','--read-only','--tmpfs','/tmp:rw,noexec,mode=1777,size=64m','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','128','--memory','1g','--cpus','1',...mounts,...env,'herald-git:1','sh','-c',script,'sh',hosts,...cmd],{timeout:Math.min(3600,Math.max(30,Number(b.timeoutSeconds)||900))*1000,maxBuffer:8*1024*1024},(e:any,stdout,stderr)=>{if(e?.killed)execFile('docker',['rm','-f',name],()=>{});resolve({code:e?(e.code??1):0,out:`${stdout}${stderr?'\n'+stderr:''}`.split(key).join('[redacted]')});});p.stdin?.end(key);});
 const job=(previous||Promise.resolve()).catch(()=>{}).then(exec1);if(lockKey){locks.set(lockKey,job);void job.finally(()=>{if(locks.get(lockKey)===job)locks.delete(lockKey);});}
 const started=Date.now(),r=await job;
 return {exitCode:r.code,elapsedSeconds:Math.round((Date.now()-started)/1000),repo,dir:action==='ls-remote'?undefined:dir,output:r.out.replace(/ssh:\/\/git@172\.30\.77\.1:2222\//g,`git@${GITLAB}:`).replace(/ssh:\/\/git@172\.30\.77\.1:2223\//g,'git@github.com:').replace(/^\*\*.*$/gm,'').trim().slice(-30000)};
}
