import {profile} from '../../core/sdk-base.ts';
// Interactive Google subscription login helper for Antigravity (`agy login --no-browser`).
// Writes progress to control/agy-login-status.json, reads pasted auth code from /dev/shm/herald-agy-login/code,
// and stores agy's auth state under control/agy-login (mode 700).
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {event, now, root, instanceShmDir} from '../../core/sdk-base.ts';

const exec = promisify(execFile);
const BIN = join(root, 'tools', 'antigravity', 'bin', 'agy');
const LOGIN_HOME = join(root, 'control', 'agy-login');
const DIR = instanceShmDir('agy-login');
const STATUS_FILE = join(root, 'control', 'agy-login-status.json');

mkdirSync(DIR, {recursive: true, mode: 0o700});
mkdirSync(LOGIN_HOME, {recursive: true, mode: 0o700});

const state = {phase: 'starting', started: now(), pid: process.pid, method: 'google'};
const save = () => writeFileSync(STATUS_FILE, JSON.stringify(state), {mode: 0o600});
save();

const env = {...process.env, HOME: LOGIN_HOME, BROWSER: '/bin/false', NO_COLOR: '1'};
if (process.env.AGY_HTTPS_PROXY) {
 env.HTTPS_PROXY = process.env.AGY_HTTPS_PROXY;
 env.https_proxy = process.env.AGY_HTTPS_PROXY;
}
const p = spawn(BIN, ['login', '--no-browser'], {cwd: DIR, env, stdio: ['pipe', 'pipe', 'pipe']});
let log = '';

function output(b) {
 log = (log + b.toString()).slice(-60000);
 writeFileSync(join(DIR, 'login.log'), log, {mode: 0o600});
 const clean = log.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
 const urls = clean.match(/https:\/\/[^\s<>"'\x1b]+/g) || [];
 const url = urls.find(u => {
  try {
   const x = new URL(u);
   return /google\.com|antigravity\.google/i.test(x.hostname) && (/oauth|auth|signin|login/i.test(x.pathname + x.search) || x.hostname === 'accounts.google.com');
  } catch { return false; }
 }) || urls[0];
 if (url && state.url !== url) {
  state.phase = 'waiting_for_login';
  state.url = url;
  save();
 }
}

p.stdout.on('data', output);
p.stderr.on('data', output);

const timer = setInterval(() => {
 const f = join(DIR, 'code');
 if (existsSync(f)) {
  const code = readFileSync(f, 'utf8').trim();
  unlinkSync(f);
  if (code) p.stdin.write(code + '\n');
 }
}, 1000);

let finished = false;
const finish = () => {
 if (finished) return;
 finished = true;
 clearInterval(timer);
 clearTimeout(timeoutTimer);
 rmSync(DIR, {recursive: true, force: true});
};
const timeoutTimer = setTimeout(() => {
 state.phase = 'failed';
 state.error = (profile.defaultLocale === 'en' ? `Sign-in timed out after 10 minutes. Start again.` : '登录超时（10 分钟），请重新发起');
 save();
 try { p.kill('SIGTERM'); } catch {}
 finish();
}, 10 * 60 * 1000);

p.on('error', () => {
 state.phase = 'failed';
 state.error = (profile.defaultLocale === 'en' ? `Could not start Antigravity (agy) sign-in.` : 'Antigravity (agy) 登录进程未启动');
 save();
 finish();
});

p.on('close', async code => {
 clearInterval(timer);
 clearTimeout(timeoutTimer);
 if (finished) return;
 finished = true;
 try {
  if (code !== 0) throw Error((profile.defaultLocale === 'en' ? `Google sign-in did not finish. Try again.` : '登录未完成，请重新发起 Google 登录流程'));
  await exec(BIN, ['login', '--status'], {cwd: DIR, env, timeout: 30000});
  state.phase = 'authenticated';
  state.completed = now();
  delete state.url;
  delete state.error;
  event('auth', (profile.defaultLocale === 'en' ? `Antigravity subscription sign-in complete.` : 'Antigravity 账号订阅登录已完成'));
 } catch (e) {
  state.phase = 'failed';
  state.error = String(e?.message || e);
 }
 save();
 rmSync(DIR, {recursive: true, force: true});
});
