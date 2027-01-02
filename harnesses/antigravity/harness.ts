import {t as tr} from '../../core/sdk.ts';
// Antigravity (Google's `agy` CLI, headless: `agy -p --output-format stream-json`): runs on the host via driver.mjs
// using the owner's Google OAuth login (stored under <data>/control/agy-login), while all file/shell tools execute
// inside the isolated task container through Herald's MCP server.
import {instanceShmDir, loginUnitArgs} from '../../core/sdk-base.ts';
import {existsSync, readFileSync, writeFileSync, mkdirSync, statSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {z} from 'zod';
import {defineHarness, profileEnv, requireRole, root} from '../../core/sdk.ts';

const exec = promisify(execFile);
const BIN = join(root, 'tools', 'antigravity', 'bin', 'agy');
const DRIVER = join(import.meta.dirname, 'driver.mjs');
const LOGIN_HOME = join(root, 'control', 'agy-login');
const STATUS_FILE = join(root, 'control', 'agy-login-status.json');
export const AGY_NOT_FOUND_RE = /\bNOT_FOUND\b|(?:\bcode\b["':\s=]+404\b|\bHTTP\s+404\b|\bstatus\b["':\s=]+404\b)|Requested entity was not found/i;

const agyLoginState = () => {
 try { return JSON.parse(readFileSync(STATUS_FILE, 'utf8')); }
 catch { return {phase: 'not_started'}; }
};
let cachedAgyVersion: {mtime: number, value: string | null} | null = null;
let versionRefreshing = false;
const refreshAgyVersion = (mtime: number) => {
 if (versionRefreshing) return;
 versionRefreshing = true;
 exec(BIN, ['--version'], {timeout: 5000, encoding: 'utf8'})
  .then(r => { cachedAgyVersion = {mtime, value: String(r.stdout || '').trim() || null}; })
  .catch(() => { cachedAgyVersion = {mtime, value: null}; })
  .finally(() => { versionRefreshing = false; });
};
const agyVersion = () => {
 try {
  if (!existsSync(BIN)) { cachedAgyVersion = null; return null; }
  const mtime = statSync(BIN).mtimeMs;
  if (!cachedAgyVersion || cachedAgyVersion.mtime !== mtime) refreshAgyVersion(mtime);
  return cachedAgyVersion?.value ?? null;
 } catch { return null; }
};
agyVersion();
const agyStatus = () => {
 const login = agyLoginState();
 const agyInstalled = existsSync(BIN);
 const agyAuthenticated = login?.phase === 'authenticated';
 return {login, agyInstalled, agyVersion: agyVersion(), agyAuthenticated};
};

const harness = defineHarness({
 id: 'antigravity',
 label: 'Antigravity',
 get description() { return tr("Run Google Antigravity (agy) on the host with a Google login. Tools run inside the task container via MCP.", "Google Antigravity 的命令行（agy），在宿主机使用 Google 账号登录运行；工具通过 MCP 在任务容器内执行。"); },
 models: {
  perRole: true,
  defaults: {work: 'gemini-4-neon-medium', listen: 'gemini-helium-low', light: 'gemini-helium-medium', cli: 'gemini-helium-medium'},
  suggestions: ['gemini-helium-medium', 'gemini-helium-low', 'gemini-helium-high', 'gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-medium', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-pro-orchestrator'],
 },
 mcpTransports: ['stdio', 'http'],
 launch: {where: 'host', driver: DRIVER},
 driverMarker: 'antigravity/driver.mjs',
 ready() {
  if (!existsSync(BIN)) return {ok: false, reason: tr("agy is not installed on this server.", "服务器上还没有安装 agy")};
  if (agyStatus().agyAuthenticated) return {ok: true};
  return {ok: false, reason: tr("Sign in with Google.", "还没有登录 Google 账号")};
 },
 authFailed(err: string) {
  return /Authentication required|not logged into Antigravity|silent auth failed|not signed in|invalid_grant|accounts\.google\.com\/o\/oauth2\/auth/i.test(String(err || ''))
   ? tr("Google OAuth credentials have expired or are unavailable.", "Google OAuth 登录失效或未加载") : null;
 },
 limitReset(err: string) {
  if (/quota|rate.?limit|resource.?exhausted|429/i.test(String(err || ''))) {
   return new Date(Date.now() + 30 * 60e3).toISOString();
  }
  return null;
 },
 refused(err: string) {
  return AGY_NOT_FOUND_RE.test(String(err || ''));
 },
 status: () => agyStatus(),
 connectors: {antigravity: {label: 'Antigravity', scenes: ['private'], status: () => {
  const x = agyStatus();
  const problem = !x.agyInstalled ? tr("agy is not installed on this server.", "服务器未安装 agy")
   : !x.agyAuthenticated ? (x.login?.phase === 'waiting_for_login' ? tr("Waiting for a sign-in code", "等待输入登录码") : tr("Sign in with Google", "未登录 Google 账号")) : '';
  return {
   configured: x.agyAuthenticated, enabled: true, required: false, status: problem ? 'needs_action' : 'ok',
   detail: problem || [tr("Signed in", "已登录"), x.agyVersion && `agy ${x.agyVersion}`].filter(Boolean).join(' · '),
  };
 }}},
 routes(app) {
  app.post('/api/execution/antigravity/login', async (req, reply) => {
   if (!requireRole(req, ['owner', 'admin'])) return reply.code(403).send({error: tr("Access denied.", "无权操作")});
   const s = agyStatus();
   if (s.login?.phase === 'waiting_for_login' || s.login?.phase === 'starting') return s.login;
   if (!s.agyInstalled) return reply.code(409).send({error: tr("Antigravity (agy) is not installed.", "Antigravity (agy) 尚未安装")});
   mkdirSync(LOGIN_HOME, {recursive: true, mode: 0o700});
   const proxyEnvs = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'AGY_HTTPS_PROXY']
    .filter(k => process.env[k]).map(k => `--setenv=${k}=${process.env[k]}`);
   await exec('systemd-run', [...loginUnitArgs('agy'), '--collect', '--property=UMask=0077', '--setenv=PATH=/usr/local/bin:/usr/bin:/bin',
    ...proxyEnvs, `--setenv=HERALD_PROFILE=${profileEnv().HERALD_PROFILE}`, '/usr/local/bin/node', join(import.meta.dirname, 'login.mjs')]);
   return {phase: 'starting'};
  });
  app.post('/api/execution/antigravity/login-code', async (req, reply) => {
   if (!requireRole(req, ['owner', 'admin'])) return reply.code(403).send({error: tr("Access denied.", "无权操作")});
   const p = z.object({code: z.string().trim().min(1).max(4096)}).parse(req.body);
   if (agyStatus().login?.phase !== 'waiting_for_login') return reply.code(409).send({error: tr("No Antigravity sign-in is pending.", "没有等待登录的 Antigravity 流程")});
   mkdirSync(instanceShmDir('agy-login'), {recursive: true, mode: 0o700});
   writeFileSync(join(instanceShmDir('agy-login'), 'code'), p.code, {mode: 0o600});
   return {ok: true};
  });
 },
 hasSession: home => existsSync(join(home, 'antigravity', 'conversation.json')),
});
export default harness;
