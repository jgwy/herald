import {t as tr} from '../../core/sdk.ts';
import {readFileSync,writeFileSync,mkdirSync,readdirSync,existsSync} from 'node:fs';
import {join,relative} from 'node:path';
import {TZ, credential, db, now, root, seal, unseal} from '../../core/sdk-base.ts';
export function saveAccount(dir:string,authStatus:any){
 if(!['claude.ai','oauth_token'].includes(authStatus.authMethod)||!authStatus.loggedIn)throw Error(tr("Sign in with a Claude subscription. API keys are not supported here.", "仅允许 Claude 账号订阅登录，不使用 API Key"));
 const files:Record<string,string>={};for(const name of ['.credentials.json','.claude.json'])if(existsSync(join(dir,name)))files[name]=readFileSync(join(dir,name)).toString('base64');
 if(!files['.credentials.json'])throw Error(tr("No sign-in credentials found.", "未找到账号登录凭据"));
 const value={files,verified:true,authMethod:authStatus.authMethod,subscriptionType:authStatus.subscriptionType||null,updated:now()};
 db.prepare('INSERT INTO credentials VALUES(?,?,?,?) ON CONFLICT(space_id,kind) DO UPDATE SET value=excluded.value,updated=excluded.updated').run('private','claude_code_account',seal(value),now());
}
/** The stored login's credentials file (text), and when its access token expires: runs compare copies by this. */
export function storedCredentials(){const d=credential('private','claude_code_account')?.files?.['.credentials.json'];return d?Buffer.from(d,'base64').toString():'';}
export function credentialsExpiry(text:string){try{return Number(JSON.parse(text).claudeAiOauth?.expiresAt)||0;}catch{return 0;}}
export function restoreAccount(dir:string){const auth=credential('private','claude_code_account');if(!auth?.verified)throw Error(tr("Complete Claude Code sign-in first.", "Claude Code 尚未完成账号登录"));mkdirSync(dir,{recursive:true,mode:0o700});for(const [name,data] of Object.entries(auth.files))writeFileSync(join(dir,name),Buffer.from(data as string,'base64'),{mode:0o600});}
export function saveClaudeSession(dir:string,key:string){const files:Record<string,string>={};function collect(p:string){if(!existsSync(p))return;for(const f of readdirSync(p,{withFileTypes:true})){const full=join(p,f.name);if(f.isDirectory())collect(full);else if(f.isFile()&&!f.name.includes('credentials'))files[relative(dir,full)]=readFileSync(full).toString('base64');}}collect(join(dir,'projects'));if(existsSync(join(dir,'herald-session.json')))files['herald-session.json']=readFileSync(join(dir,'herald-session.json')).toString('base64');const folder=join(root,'control','claude-sessions');mkdirSync(folder,{recursive:true,mode:0o700});writeFileSync(join(folder,key+'.sealed'),seal({files,updated:now()}),{mode:0o600});}
export function restoreClaudeSession(dir:string,key:string){const path=join(root,'control','claude-sessions',key+'.sealed');if(!existsSync(path))return;const bundle=unseal(readFileSync(path,'utf8'));for(const [p,data] of Object.entries(bundle.files)){if(p.startsWith('/')||p.split('/').includes('..'))throw Error('Invalid session file');mkdirSync(join(dir,p,'..'),{recursive:true,mode:0o700});writeFileSync(join(dir,p),Buffer.from(data as string,'base64'),{mode:0o600});}}
export function claudeEnv(home:string){return {PATH:'/usr/local/bin:/usr/bin:/bin',HOME:home,CLAUDE_CONFIG_DIR:home,TZ,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',DISABLE_NON_ESSENTIAL_MODEL_CALLS:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_EXTRA_USAGE_COMMAND:'1',DISABLE_UPGRADE_COMMAND:'1'};}
