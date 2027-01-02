import {t as tr} from '../../core/sdk.ts';
// Claude Code: runs on the host with the owner's Claude subscription (never an API key). The task container is only its
// shell: the driver (driver.mjs) starts `claude -p` with Herald's MCP server, whose bash tool runs in the container.
// Sessions are sealed per conversation (vault.ts) and resumed; the account login is a dashboard flow (login.mjs).
//
// Entry points: the default export (the harness definition), claudeStatus (login/install/account state) and usageReset
// (when a usage-limit message says the limit resets).
import {instanceShmDir, loginUnitArgs} from '../../core/sdk-base.ts';
import {existsSync, readFileSync, readlinkSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {CLAUDE_BIN} from './bin.ts';
import {brokerURL, credential, db, defineHarness, localTime, monthStart, profileEnv, requireRole, root, tokenStats, tzOffset} from '../../core/sdk.ts';

const exec = promisify(execFile);
const DRIVER = join(import.meta.dirname, 'driver.mjs');

// The account credential is unsealed only when its row changes; readiness is asked before every task start.
let accountCache: {updated: string, auth: any} | null = null;
function account() {
 const row: any = db.prepare("SELECT updated FROM credentials WHERE space_id='private' AND kind='claude_code_account'").get();
 if (!row) return (accountCache = null);
 if (accountCache?.updated !== row.updated) {
  const auth = credential('private', 'claude_code_account');
  accountCache = {
   updated: row.updated,
   auth: {verified: auth?.verified === true, authMethod: auth?.authMethod || null, subscriptionType: auth?.subscriptionType || null},
  };
 }
 return accountCache;
}
/** The installed version is the name of the directory the claude symlink points to (…/versions/2.1.314). */
const version = () => { try { return basename(readlinkSync(CLAUDE_BIN)); } catch { return null; } };
/** The login helper's progress (login.mjs writes it). */
const login = () => {
 try { return JSON.parse(readFileSync(join(root, 'control', 'claude-login-status.json'), 'utf8')); }
 catch { return {phase: 'not_started'}; }
};

/** Login, install and account state (the dashboard's Claude card and /api/state.execution read this). */
export function claudeStatus() {
 const a = account();
 return {login: login(), claudeInstalled: existsSync(CLAUDE_BIN), claudeVersion: version(), claudeAuthenticated: a?.auth.verified === true,
  authMethod: a?.auth.authMethod || null, subscriptionType: a?.auth.subscriptionType || null, accountUpdated: a?.updated || null};
}

// "You've hit your 5-hour limit · resets 2am (<zone>)" / "resets 3:30pm" → ISO time two minutes after the next such
// moment (configured time zone, which is also the zone the Claude process runs in).
// "You've hit your limit · resets 6am (Asia/Shanghai)" (5-hour window) or, for the weekly limit,
// "You've hit your weekly limit · resets Dec 12, 6am (Asia/Shanghai)". The weekly form carries a date; without it in
// the pattern a weekly limit was not recognised at all.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RESET_RE = /hit your .*limit.*resets\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i;
export function usageReset(err: string, nowMs = Date.now()) {
 const m = RESET_RE.exec(err);
 if (!m) return null;
 const [, mon, day, hour, minute, half] = m;
 const h = Number(hour) % 12 + (half.toLowerCase() === 'pm' ? 12 : 0), min = Number(minute || 0);
 const [y, mo, d] = localTime(new Date(nowMs), 10).split('-').map(Number);
 const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1;
 if (mon && month < 0) return null;
 const at = (year: number, monthIndex: number, date: number) => Date.UTC(year, monthIndex, date, h, min) - tzOffset() * 60e3 + 120e3;
 let t: number;
 if (month >= 0) {
  t = at(y, month, Number(day));
  // "resets Jan 2" seen in late December is next year.
  if (t < nowMs - 86400e3) t = at(y + 1, month, Number(day));
 } else {
  t = at(y, mo - 1, d);
  if (t <= nowMs) t += 86400e3;
 }
 return new Date(t).toISOString();
}

const harness = defineHarness({
 id: 'claude-code',
 label: 'Claude Code',
 get description() { return tr("Run Claude Code on the host with a subscription. Shell commands run inside the task container.", "Anthropic 的 Claude Code，用账号订阅登录；在服务器上运行，任务容器作它的 shell。"); },
 models: {perRole: true, pattern: /^claude-[a-z0-9.-]{3,40}$/,
  // Every role uses the work model unless the deployment (profile.models.defaults) or the owner's setting says otherwise.
  defaults: {work: 'claude-opus-5-5'},
  suggestions: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']},
 mcpTransports: ['stdio', 'http', 'sse'],
 launch: {where: 'host', driver: DRIVER},
 driverMarker: 'claude-code/driver.mjs',
 ready() {
  if (!existsSync(CLAUDE_BIN)) return {ok: false, reason: tr("Claude Code is not installed on this server.", "服务器未安装 Claude Code")};
  return account()?.auth.verified ? {ok: true} : {ok: false, reason: tr("Sign in to Claude.", "未登录 Claude 账号")};
 },
 status: () => claudeStatus(),
 // The account card on the private scene's 连接 page (its web part: web/index.tsx).
 connectors: {claude: {label: 'Claude Code', scenes: ['private'], status: () => {
  const x = claudeStatus();
  const problem = !x.claudeInstalled ? tr("Claude Code is not installed on this server.", "服务器未安装 Claude Code")
   : !x.claudeAuthenticated ? (x.login?.phase === 'waiting_for_login' ? tr("Waiting for a sign-in code", "等待输入登录码") : tr("Sign in to resume tasks", "未登录，任务暂停执行")) : '';
  return {
   configured: x.claudeAuthenticated, enabled: true, required: true, updated: x.accountUpdated || undefined, status: problem ? 'needs_action' : 'ok',
   detail: problem || [tr("Signed in", "已登录"), x.subscriptionType, x.claudeVersion && `Claude Code ${x.claudeVersion}`].filter(Boolean).join(' · '),
  };
 }}},
 statusLines() {
  const s = claudeStatus();
  /** Token counts as 1.23M / 456k / 789. */
  const k = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
  const day = tokenStats(new Date(Date.now() - 86400e3).toISOString());
  const mon = tokenStats(monthStart());
  return [`Claude Code：${s.claudeAuthenticated ? tr("Signed in. Check your Claude account for remaining subscription usage.", "账号已登录，订阅额度以 Claude 账户为准，服务端无法读取剩余量") : tr("Signed out", "未登录")}`,
   tr("Claude in the last 24 hours: {runs} turns, {second} tokens ({third} fresh input, {fourth} cache reads, {fifth} output), about ${apiEquivalentUsd} at API rates.", "Claude 近 24 小时：{runs} 轮，{second} token（新输入 {third}、缓存读 {fourth}、输出 {fifth}），按 API 价折合约 ${apiEquivalentUsd}", {runs: day.runs, second: k(day.total), third: k(day.input + day.cacheWrite), fourth: k(day.cacheRead), fifth: k(day.output), apiEquivalentUsd: day.apiEquivalentUsd}),
   tr("Claude this month: {runs} turns, {second} tokens, about ${apiEquivalentUsd} at API rates. Check Settings → Usage on claude.ai for remaining quota.", "Claude 本月：{runs} 轮，{second} token，折合约 ${apiEquivalentUsd}；订阅剩余额度请看 claude.ai 设置 → 用量", {runs: mon.runs, second: k(mon.total), apiEquivalentUsd: mon.apiEquivalentUsd})];
 },
 // Claude keeps its own session per conversation (sealed in control/claude-sessions); a new generation has none and
 // gets the hand-over of earlier answers like any executor.
 nativeMemory: true,
 hasSession: (_home, key) => existsSync(join(root, 'control', 'claude-sessions', key + '.sealed')),
 limitReset: (err, lastSaid) => usageReset(err) || usageReset(lastSaid),
 refused: err => /safeguards flagged/i.test(err),
 // The subscription or login itself is unusable ("payment is past due", "OAuth session expired").
 authFailed: err => /payment is past due|can't use your Claude subscription/i.test(err) ? tr("Subscription inactive or unavailable", "订阅欠费或不可用")
  : /OAuth session expired|Failed to authenticate|authentication_error|Please run \/login|Invalid API key|not logged in/i.test(err) ? tr("Sign-in expired", "登录已失效") : null,
 // Summary of its own idle session with Claude Code's /compact, while the prompt cache is still warm.
 compact({sessionKey, space, mode, instructions, maxOutputTokens, onDone}) {
  const p: any = spawn('/usr/local/bin/node', [DRIVER], {detached: true, env: {...process.env, ...profileEnv()}, stdio: ['pipe', 'pipe', 'pipe']});
  let out = '';
  p.stdout.on('data', (b: any) => { out += b; });
  // The driver prints {ok,…} as its last line in compact mode.
  p.on('close', () => {
   let x: any = {};
   try { x = JSON.parse(out.trim().split('\n').pop() || '{}'); } catch {}
   onDone(!!x.ok);
  });
  const task = {
   compact: true, compactInstructions: instructions, sessionKey, space, mode, executor: 'claude-code', chat: {},
   broker: brokerURL, token: 'compact', maxOutputTokens,
  };
  p.stdin.end(JSON.stringify(task));
  return p;
 },
 // Account login (subscription, never an API key): a helper unit drives `claude auth login`; the owner pastes the code.
 routes(app) {
  app.post('/api/execution/claude/login', async (req, reply) => {
   requireRole(req, ['owner', 'admin']);
   const s = claudeStatus();
   if (s.login?.phase === 'waiting_for_login' || s.login?.phase === 'starting') return s.login;
   if (!s.claudeInstalled) return reply.code(409).send({error: tr("Claude Code is not installed.", "Claude Code 尚未安装")});
   await exec('systemd-run', [...loginUnitArgs('claude'), '--collect', '--property=UMask=0077', '--setenv=PATH=/usr/local/bin:/usr/bin:/bin',
    `--setenv=HERALD_PROFILE=${profileEnv().HERALD_PROFILE}`, '/usr/local/bin/node', join(import.meta.dirname, 'login.mjs')]);
   return {phase: 'starting'};
  });
  app.post('/api/execution/claude/login-code', async (req, reply) => {
   requireRole(req, ['owner', 'admin']);
   const p = z.object({code: z.string().trim().min(1).max(4096)}).parse(req.body);
   if (claudeStatus().login?.phase !== 'waiting_for_login') return reply.code(409).send({error: tr("No Claude Code sign-in is pending.", "没有等待登录的 Claude Code 流程")});
   writeFileSync(join(instanceShmDir('claude-login'), 'code'), p.code, {mode: 0o600});
   return {ok: true};
  });
 },
});
export default harness;
