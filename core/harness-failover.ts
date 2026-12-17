// Model and effort per task role, and what happens after a failed run (handleFailure): a takeover by the next harness
// with a hand-over note, or a later retry. Part of the harness facade (harness.ts).
import {db, credential, getSetting, setSetting, now, event, collabSettings} from './store.ts';
import {TZ_LABEL, localTime, profile} from './profile.mjs';
import {takeoverLines} from './extensions.ts';
import {type Role, harnessLabel, harnessOf} from './harness-registry.ts';
import {harnessOrder, limitedUntil, noticeOwner, ready, setLimited, takeover} from './harness-state.ts';
// ---- models and effort per task role
const ROLE_EFFORT_DEFAULTS: Partial<Record<Role, string>> = {light: 'low', cli: 'medium', quiet: 'medium'};
/** Effort per role: work and Q&A from the collaboration settings, the others from roleEfforts. */
export function roleEffort(role: Role): string {
 const st: any = collabSettings();
 if (role === 'work') return st.workEffort;
 if (role === 'qa') return st.qaEffort;
 return (getSetting('roleEfforts', {}) || {})[role] || ROLE_EFFORT_DEFAULTS[role]!;
}
export function setRoleEffort(role: Role, effort: string) {
 setSetting('roleEfforts', {...(getSetting('roleEfforts', {}) || {}), [role]: effort});
}
/** The deployment's default model for a harness and role (profile.models.defaults[harness][role], else its work). */
function profileModel(id: string, role: Role): string {
 const d = profile.models?.defaults?.[id] || {};
 return d[role] || d.work || '';
}
/** The model a harness uses for a role: the harness's own choice, then the owner's setting (per-role harnesses) or the
 *  connection's model, then the deployment's default (profile), then the harness's built-in default. */
export function harnessModel(id: string, role: Role, space = 'private'): string {
 const h = harnessOf(id);
 if (!h) return '';
 const own = h.model?.(space, role);
 if (own) return own;
 const chosen = h.models?.perRole
  ? (getSetting('harnessModels', {}) || {})[id]?.[role]
  : h.connection && credential('private', h.connection.kind)?.model;
 return chosen || profileModel(id, role) || h.models?.defaults?.[role] || h.models?.defaults?.work || '';
}
export function setHarnessModel(id: string, role: Role, model: string) {
 const all = getSetting('harnessModels', {}) || {};
 setSetting('harnessModels', {...all, [id]: {...(all[id] || {}), [role]: model}});
}

// ---- failures: usage limit, model-service outage, safeguard refusal, account failure → another harness or a later retry
export const label = (id: string) => harnessLabel(id);
const AUTH_PAUSE_MS = 30 * 60e3;
/** A relayed harness's rejected / unknown model calls this recent mean its model service is failing. */
const OUTAGE_WINDOW_MS = 60 * 60e3;
const TAKEOVER = '【接手】';
/** HH:MM of an ISO time in the owner's time zone. */
const hhmm = (iso: string) => localTime(iso).slice(11, 16);
/** One tool call of the harness before, on one line: its name and arguments, or the raw row when it isn't one. */
function callLine(x: any, raw: string) {
 const shown = x?.name ? `${x.name} ${typeof x.arguments === 'string' ? x.arguments : JSON.stringify(x.arguments || '')}` : String(raw);
 return shown.replace(/\s+/g, ' ').slice(0, 220);
}
/** The content blocks of an assistant checkpoint (an array, or a message with a content array). */
const contentBlocks = (x: any): any[] => Array.isArray(x) ? x : Array.isArray(x?.content) ? x.content : [];
/** The prompt for the harness taking a task over: what the one before it already did, so it continues instead of
 *  starting over and redoing work it knows nothing of. */
function takeoverPrompt(t: any, from: string): string {
 const goal = String(t.prompt || '').replace(new RegExp(`^${TAKEOVER}[\\s\\S]*?\n【原请求】\n`), '');
 const rows = db.prepare("SELECT kind,text FROM checkpoints WHERE task_id=? AND kind IN ('assistant','tool/call') ORDER BY id DESC LIMIT 60")
  .all(t.id) as any[];
 if (!rows.length) return goal;
 const calls: string[] = [], said: string[] = [];
 for (const r of rows.reverse()) {
  let x: any = null;
  try {
   x = JSON.parse(r.text);
  } catch {}
  if (r.kind === 'tool/call') {
   calls.push(callLine(x, r.text));
   continue;
  }
  for (const c of contentBlocks(x)) {
   if (c?.type === 'text' && c.text?.trim()) said.push(String(c.text).replace(/\s+/g, ' ').slice(0, 600));
  }
 }
 // What it left outside (extensions' takeover lines, e.g. every cloud job with its error): never submit those again.
 const jobs = takeoverLines(t).map(x => '- ' + x);
 return `${TAKEOVER}这条请求原由 ${label(from)} 执行，中途它停了（账号、额度或服务问题），现在由你接着做。工作目录里的文件都还在；它已做的事见下，先核对现状再继续，不重做已完成的部分，不重复提交已有的作业。完整记录在 /session/continuity.json。
${jobs.length ? `它留下的作业和外部记录：\n${jobs.join('\n')}\n` : ''}它最后的几步操作：
${calls.slice(-12).map(c => '- ' + c).join('\n') || '（无）'}
${said.length ? `它最后说的话：\n${said.slice(-3).map(c => '> ' + c).join('\n')}\n` : ''}【原请求】
${goal}`;
}
/** The harness ready soonest among those (other than `cur`) that are only over their usage limit, if any. */
function firstBack(cur: string) {
 return harnessOrder()
  .filter(id => id !== cur && ready(id) && limitedUntil(id))
  .sort((a, b) => Date.parse(limitedUntil(a)!) - Date.parse(limitedUntil(b)!))[0];
}
/** Decides what happens to a task whose run failed. Returns a description of what was done, or null (the caller blocks it). */
export function handleFailure(t: any, err: string, lastSaid: string): string | null {
 const cur = t.executor, h = harnessOf(cur);
 const requeue = (to: string, error: string, pin = false) => {
  // A failover pin holds for the run it was made for only (executorAuto; the scheduler drops it when it claims the task).
  const sql = `UPDATE tasks SET status='queued',executor=?,${pin ? "origin=json_set(origin,'$.executor',?,'$.executorAuto',json('true'))," : ''}prompt=?,error=?,next_wake=NULL,updated=? WHERE id=?`;
  db.prepare(sql).run(...(pin ? [to, to] : [to]), takeoverPrompt(t, cur), error, now(), t.id);
 };
 // The account can't run at all (expired login, unpaid subscription): out of rotation for a while, the owner told once,
 // the task continues on the next harness right away instead of sitting blocked.
 const auth = h?.authFailed?.(err) || null;
 if (auth) {
  const first = !limitedUntil(cur), until = new Date(Date.now() + AUTH_PAUSE_MS).toISOString();
  setLimited(cur, until);
  if (first) {
   event('error', `${label(cur)} 账号不可用（${auth}），暂停使用 ${Math.round(AUTH_PAUSE_MS / 60e3)} 分钟`, t.space_id, t.id);
   noticeOwner(t.id, `${label(cur)} 账号不可用：${auth}。已暂停使用 ${label(cur)}，任务改由其他执行器接手；处理好账号后它会自动恢复（每 ${Math.round(AUTH_PAUSE_MS / 60e3)} 分钟重试一次）。`);
  }
  const next = takeover(cur);
  if (next) {
   requeue(next, `${label(cur)} 账号不可用（${auth}），改由 ${label(next)} 接着做`, true);
   event('progress', `${label(cur)} 账号不可用，改由 ${label(next)} 接着做`, t.space_id, t.id);
   return 'takeover';
  }
  db.prepare("UPDATE tasks SET status='scheduled',error=?,next_wake=?,updated=? WHERE id=?")
   .run(`${label(cur)} 账号不可用（${auth}），也没有其他执行器可接手；${TZ_LABEL} ${hhmm(until)} 自动重试`, until, now(), t.id);
  event('progress', `${label(cur)} 账号不可用，任务排到 ${until} 重试`, t.space_id, t.id);
  return 'retry-after-reset';
 }
 // Usage limit: the next harness takes this task now (and new ones until the reset); none → retry after the reset.
 const reset = h?.limitReset?.(err, lastSaid) || null;
 if (reset) {
  setLimited(cur, reset);
  const next = takeover(cur);
  if (next) {
   requeue(next, `${label(cur)} 用量额度已用完（${TZ_LABEL} ${hhmm(reset)} 重置），改由 ${label(next)} 执行`);
   event('progress', `${label(cur)} 用量额度已用完，改由 ${label(next)} 执行`, t.space_id, t.id);
   return 'takeover';
  }
  db.prepare("UPDATE tasks SET status='scheduled',error=?,next_wake=?,updated=? WHERE id=?")
   .run(`${label(cur)} 用量额度已用完，${TZ_LABEL} ${hhmm(reset)} 自动重跑`, reset, now(), t.id);
  event('progress', `${label(cur)} 用量额度已用完，任务排到 ${reset} 重跑`, t.space_id, t.id);
  return 'retry-after-reset';
 }
 // The model service behind a relayed harness refused or dropped the calls (outage, no channel, no funds): another
 // harness takes it over once; if every other one is over its limit, the first to come back reruns it after its reset.
 const outage = h?.relayed && db.prepare("SELECT 1 FROM usage WHERE task_id=? AND status IN ('rejected','outcome_unknown') AND created>=?")
  .get(t.id, new Date(Date.now() - OUTAGE_WINDOW_MS).toISOString());
 if (outage && !/^【执行器故障转/.test(String(t.error || ''))) {
  const next = takeover(cur);
  if (next) {
   requeue(next, `【执行器故障转 ${label(next)}】${label(cur)} 的模型服务出错，改由 ${label(next)} 执行`, true);
   event('progress', `${label(cur)} 的模型服务出错，改由 ${label(next)} 执行`, t.space_id, t.id);
   return 'takeover';
  }
 }
 // The model's own safeguards refused this turn (e.g. a false positive on SSH/rsync work): another harness takes it.
 if (h?.refused?.(err)) {
  const next = takeover(cur);
  if (next) {
   requeue(next, `${label(cur)} 的安全审查误拦了这条，改由 ${label(next)} 执行`);
   event('progress', `安全审查误拦，改由 ${label(next)} 执行`, t.space_id, t.id);
   return 'takeover';
  }
 }
 if (outage) {
  const back = firstBack(cur);
  if (back) {
   const at = limitedUntil(back)!;
   db.prepare("UPDATE tasks SET status='scheduled',executor=?,origin=json_set(origin,'$.executor',?,'$.executorAuto',json('true')),error=?,next_wake=?,updated=? WHERE id=?")
    .run(back, back, `${label(cur)} 的模型服务出错，${label(back)} 额度 ${TZ_LABEL} ${hhmm(at)} 恢复后由它重跑`, at, now(), t.id);
   event('progress', `${label(cur)} 的模型服务出错，等 ${label(back)} 恢复后重跑`, t.space_id, t.id);
   return 'retry-after-reset';
  }
 }
 return null;
}
