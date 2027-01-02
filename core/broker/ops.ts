import {t as tr} from '../i18n/server.ts';
// Operations view for any owner-initiated task (ownerSpoke, including groups; keep operational details out of group
// replies): service logs, the task queue across every space, single-task timelines, events, extensions' jobs, service
// health and read-only SQL. Nothing here writes. Other sessions are refused: logs and queues mix every company's and
// friend's work.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {constants, DatabaseSync} from 'node:sqlite';
import {db, root} from '../store.ts';
import {CLI_KEY_RE} from '../profile.mjs';
import {OWNER, profile} from '../profile.mjs';
import {isDashboardOwner, ownerSeat, ownerSpoke} from '../access/index.ts';
import {opsSectionList, sectionOf, taskDetails} from '../extensions.ts';

const exec = promisify(execFile);
/** Filesystems the health check reports: the profile's, else the data root's and the root's. */
const diskPaths = () => profile.ops.diskPaths?.length ? profile.ops.diskPaths : [root, '/'];
/** The last lines of the restart log, when the profile names one. */
const restartTail = (sh: (cmd: string, args: string[]) => Promise<string>) => profile.ops.restartLog ? sh('tail', ['-5', profile.ops.restartLog]) : Promise.resolve('');
const fail = (m: string, c = 403) => Object.assign(new Error(m), {statusCode: c});
const num = (v: any, d: number, max: number) => Math.max(1, Math.min(max, Math.floor(Number(v)) || d));
const cut = (s: any, n: number) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + tr("…({length} characters)", "…（共 {length} 字）", {length: t.length}) : t; };
const TIME = /^[\w :+\-.T]{1,40}$/;

const SECRET_TOKENS = new RegExp(String.raw`\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|` + CLI_KEY_RE + String.raw`[A-Za-z0-9_-]{10,}|glpat-[\w-]{10,}|[a-z]{2,20}_api_[A-Za-z0-9]{16,}|xox[abp]-[\w-]{10,})`, 'g');
export function redact(s: string) {
 return s.replace(/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, '[token]')
  .replace(SECRET_TOKENS, '[secret]')
  .replace(/("?(?:access_token|refresh_token|password|passwd|secret|api_?key|token|authorization)"?\s*[:=]\s*)("[^"]{6,}"|[^\s,;"]{12,})/gi, '$1[redacted]')
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key]');
}

// The owner's own seat (core/access ownerSeat: his DM through any company's bot or WeChat), the dashboard, or the owner
// himself asking anywhere, groups included. Not "the private space": that refused him in his WeChat DM and in a
// company bot's DM.
function ownerOnly(t: any) {
 let o: any = {};
 try { o = JSON.parse(t?.origin || '{}'); } catch {}
 if (!ownerSeat(o) && !isDashboardOwner(o) && !ownerSpoke(t)) {
  throw fail(tr("Only {OWNER} can request operational information such as logs, task queues, service status and database records.", "运维信息（日志、任务队列、服务状态、数据库）只在{OWNER}本人发起的请求里可查", {OWNER}));
 }
}

// Account material and private review drafts stay out of the operations channel.
const SECRET_TABLES = /\b(credentials|credential_leases|cli_keys|worker_tokens|sessions|admin|temp_downloads|users|user_identities|team_invitations|private_[a-z0-9_]+)\b/i;
let ro: DatabaseSync | null = null;
function readonlyDb() {
 if (ro) return ro;
 const conn = new DatabaseSync(join(root, 'control', 'herald.sqlite'), {readOnly: true});
 // SQLite resolves views before authorizing the underlying table reads.
 conn.setAuthorizer((action, table) =>
  action === constants.SQLITE_READ && SECRET_TABLES.test(table || '') ? constants.SQLITE_DENY : constants.SQLITE_OK);
 return ro = conn;
}

export async function opsTool(w: any, b: any) {
 ownerOnly(w.task);
 const action = String(b?.action || 'help');

 if (action === 'logs') {
  const args = ['-u', String(b.unit || 'herald'), '--no-pager', '-o', 'short-iso', '-n', String(num(b.lines, 300, 5000))];
  if (!/^(herald|docker|ssh|sshd)$/.test(String(b.unit || 'herald'))) throw fail(tr("Choose herald, docker or ssh as the unit.", "unit 只能是 herald、docker、ssh"), 400);
  for (const k of ['since', 'until']) if (b[k]) { if (!TIME.test(String(b[k]))) throw fail(tr("Use a date such as \"2026-11-05 10:00\" or an offset such as \"-2h\" for {k}.", "{k} 格式如 \"2026-11-05 10:00\" 或 \"-2h\"", {k}), 400); args.push('--' + k, String(b[k])); }
  if (b.grep) { if (String(b.grep).length > 200) throw fail(tr("The grep pattern is too long.", "grep 太长"), 400); args.push(`--grep=${String(b.grep)}`, '--case-sensitive=false'); }
  const r = await exec('journalctl', args, {maxBuffer: 32 * 1024 * 1024, timeout: 30000}).catch((e: any) => ({stdout: e.stdout || '', stderr: e.stderr || String(e.message)}));
  return {lines: cut(redact(String(r.stdout)), 200000), note: r.stdout ? undefined : String((r as any).stderr || tr("No matching logs.", "没有匹配的日志")).slice(0, 300),
   hint: tr("Service logs cover connections, responses and exceptions. Use action=task for task history.", "服务日志只记连接、反应和异常；每个任务的经过用 action=task 看")};
 }

 if (action === 'tasks') {
  const where: string[] = [], vals: any[] = [];
  if (b.space) { where.push('space_id=?'); vals.push(String(b.space)); }
  if (b.status) { const st = String(b.status).split(',').map(s => s.trim()).filter(Boolean).slice(0, 8); where.push(`status IN (${st.map(() => '?').join(',')})`); vals.push(...st); }
  if (b.since) { where.push('updated>=?'); vals.push(String(b.since)); }
  if (b.q) { where.push('(title LIKE ? OR error LIKE ?)'); vals.push(`%${b.q}%`, `%${b.q}%`); }
  const rows = db.prepare(`SELECT id,space_id,status,executor,mode,title,created,updated,approved,next_wake,attempts,container,substr(error,1,400) error,
   json_extract(origin,'$.platform') platform,json_extract(origin,'$.configSpace') configSpace,json_extract(origin,'$.isPrivate') isPrivate,json_extract(origin,'$.cliName') cliName
   FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated DESC LIMIT ?`).all(...vals, num(b.limit, 30, 300));
  return {count: rows.length, tasks: rows, hint: tr("Times are UTC. Use action=task id=<prefix> for the full history.", "UTC 时间；单个任务的完整经过用 action=task id=<前缀>")};
 }

 if (action === 'task') {
  const id = String(b.id || ''); if (id.length < 6) throw fail(tr("Provide at least six ID characters.", "id 至少 6 位前缀"), 400);
  const t: any = db.prepare('SELECT * FROM tasks WHERE id LIKE ? ORDER BY created DESC LIMIT 1').get(id + '%');
  if (!t) throw fail(tr("Task not found.", "找不到任务"), 404);
  const events = db.prepare('SELECT kind,message,created FROM events WHERE task_id=? ORDER BY id DESC LIMIT 200').all(t.id).reverse();
  const checkpoints = (db.prepare('SELECT executor,kind,text,created FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 60').all(t.id) as any[]).reverse().map(c => ({...c, text: cut(redact(c.text), 3000)}));
  const usage = db.prepare("SELECT provider,currency,status,COUNT(*) n,ROUND(SUM(cost),4) cost,SUM(input_tokens) input,SUM(output_tokens) output FROM usage WHERE task_id=? GROUP BY provider,currency,status").all(t.id);
  return {...t, prompt: cut(redact(t.prompt), 8000), result: cut(redact(t.result), 20000), error: cut(redact(t.error), 4000), origin: redact(t.origin), events, checkpoints, ...taskDetails(t.id), usage};
 }

 if (action === 'events') {
  const where: string[] = [], vals: any[] = [];
  for (const k of ['space_id', 'task_id', 'kind']) if (b[k]) { where.push(`${k}=?`); vals.push(String(b[k])); }
  if (b.since) { where.push('created>=?'); vals.push(String(b.since)); }
  if (b.q) { where.push('message LIKE ?'); vals.push(`%${b.q}%`); }
  return db.prepare(`SELECT id,space_id,task_id,kind,message,created FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...vals, num(b.limit, 100, 1000));
 }

 const extra = sectionOf('ops', action);
 if (extra) return extra.run(b);

 if (action === 'health') {
  const sh = async (cmd: string, args: string[]) => { try { return String((await exec(cmd, args, {timeout: 15000, maxBuffer: 4 * 1024 * 1024})).stdout).trim(); } catch (e: any) { return String(e.stdout || e.message).trim(); } };
  const [active, since, load, disk, mem, containers, restart] = await Promise.all([
   sh('systemctl', ['is-active', 'herald']), sh('systemctl', ['show', 'herald', '-p', 'ActiveEnterTimestamp', '--value']), sh('cat', ['/proc/loadavg']),
   sh('df', ['-h', ...diskPaths()]), sh('free', ['-m']), sh('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}']), restartTail(sh)]);
  const queue = db.prepare("SELECT space_id,status,executor,COUNT(*) n,MIN(updated) oldest FROM tasks WHERE status IN ('queued','scheduled','running','awaiting_approval','paused','blocked') GROUP BY 1,2,3").all();
  const outbox = db.prepare("SELECT status,COUNT(*) n FROM outbox GROUP BY status").all();
  return {service: {active, since}, load, disk, mem, containers, queue, outbox, lastRestart: restart};
 }

 if (action === 'sql') {
  const q = String(b.query || '').trim().replace(/;+\s*$/, '');
  if (!/^(select|with|pragma\s+table_info)\b/i.test(q) || /;\s*\S/.test(q) || q.includes(';')) throw fail(tr("Supply one read-only SELECT, WITH or PRAGMA table_info statement.", "只接受一条只读 SELECT / WITH / PRAGMA table_info 语句"), 400);
  if (SECRET_TABLES.test(q)) throw fail(tr("Protected tables cannot be read.", "受保护的表不可读"), 403);
  const limit = num(b.limit, 200, 2000);
  let rows: any[];
  try {
   rows = /^(select|with)\b/i.test(q)
    ? readonlyDb().prepare(`SELECT * FROM (${q}) LIMIT ?`).all(limit)
    : readonlyDb().prepare(q).all().slice(0, limit);
  } catch (e: any) {
   if (e.errcode === 23) throw fail(tr("Access to protected tables denied.", "无权读取受保护的表"), 403); // SQLITE_AUTH
   throw fail(tr("SQL error: ", "SQL 错误：") + e.message + tr(" (Inspect the schema with PRAGMA table_info(<table>).)", "（表结构用 PRAGMA table_info(<表>) 查）"), 400);
  }
  const clean = (rows as any[]).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? redact(v) : v])));
  const text = JSON.stringify(clean);
  return text.length <= 300000 ? {count: clean.length, rows: clean} : {count: clean.length, truncated: true, rows: text.slice(0, 300000)};
 }

 return {actions: {
  logs: tr("Service logs: unit(herald|docker|ssh) since until grep lines", "服务日志：unit(herald|docker|ssh) since until grep lines"),
  tasks: tr("All tasks: space status(comma-separated) since q limit", "任务列表（所有空间）：space status(逗号分隔) since q limit"),
  task: tr("Task details: ID prefix, request, result, errors, events, checkpoints, extension records and usage", "单个任务完整经过：id（前缀）→ 请求、结果、错误、事件、执行检查点、扩展记录、用量"),
  events: tr("Event stream: space_id task_id kind since q limit", "事件流：space_id task_id kind since q limit"),
  health: tr("Service status, load, disk, containers, queue, outbox and recent restarts", "服务状态、负载、磁盘、容器、队列、发件箱、最近重启"),
  sql: tr("Read-only SQL (query) excluding protected tables. Use PRAGMA table_info(<table>) to inspect columns.", "只读 SQL（query），受保护的表除外。表结构用 PRAGMA table_info(<表>)"),
  ...Object.fromEntries(opsSectionList().map(s => [s.name, s.description])),
 }, code: tr("Read-only service source in /herald/app. See core/, channels/, harnesses/, extensions/, prompts/, web/ and docs/.", "自己的源代码只读挂在 /herald/app（core/ 控制服务、channels/ 聊天与 CLI、harnesses/ 执行器、extensions/ 扩展、prompts/ 提示词、web/ 看板、docs/ 文档）")};
}
