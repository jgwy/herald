import {profile} from '../../core/sdk-base.ts';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,writeFileSync,readFileSync,existsSync,unlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {saveAccount,claudeEnv} from './vault.ts';
import {CLAUDE_BIN} from './bin.ts';
import {event, now, root, instanceShmDir} from '../../core/sdk-base.ts';
const exec=promisify(execFile),dir=instanceShmDir('claude-login'),statusFile=join(root,'control','claude-login-status.json');
mkdirSync(dir,{recursive:true,mode:0o700});const state={phase:'starting',started:now(),pid:process.pid,method:'claude.ai'};
const save=()=>writeFileSync(statusFile,JSON.stringify(state),{mode:0o600});save();
const env={...claudeEnv(dir),BROWSER:'/bin/false'};
const p=spawn(CLAUDE_BIN,['auth','login','--claudeai'],{cwd:dir,env,stdio:['pipe','pipe','pipe']});let log='';
function output(b){log=(log+b.toString()).slice(-60000);writeFileSync(join(dir,'login.log'),log,{mode:0o600});const clean=log.replace(/\x1b\[[0-9;]*[A-Za-z]/g,'');const urls=clean.match(/https:\/\/[^\s<>"\x1b]+/g)||[];const url=urls.find(u=>{try{const x=new URL(u);return ['claude.ai','claude.com','platform.claude.com','console.anthropic.com'].includes(x.hostname)&&(/oauth|authorize/.test(x.pathname));}catch{return false;}});if(url){state.phase='waiting_for_login';state.url=url;save();}}
p.stdout.on('data',output);p.stderr.on('data',output);
const timer=setInterval(()=>{const f=join(dir,'code');if(existsSync(f)){const code=readFileSync(f,'utf8').trim();unlinkSync(f);if(code)p.stdin.write(code+'\n');}},1000);
p.on('error',()=>{state.phase='failed';state.error=(profile.defaultLocale === 'en' ? `Could not start Claude Code sign-in.` : 'Claude Code 登录进程未启动');save();clearInterval(timer);});
p.on('close',async code=>{clearInterval(timer);try{if(code!==0)throw Error((profile.defaultLocale === 'en' ? `Sign-in did not finish. Start the official sign-in flow again.` : '登录未完成，请重新发起官方登录流程'));const status=JSON.parse((await exec(CLAUDE_BIN,['auth','status'],{cwd:dir,env,timeout:30000})).stdout);saveAccount(dir,status);state.phase='authenticated';state.completed=now();delete state.url;event('auth',(profile.defaultLocale === 'en' ? `Claude Code subscription sign-in complete.` : 'Claude Code 账号订阅登录已完成'));}catch(e){state.phase='failed';state.error=e.message;}save();rmSync(dir,{recursive:true,force:true});});
