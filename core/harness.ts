// Harnesses: the agent programs that run a task (Claude Code, Codex, Antigravity, …). Each one is a folder
// harnesses/<id>/ whose harness.ts default-exports a Harness. The core names none of them: it picks one per task from
// the owner's order, starts it, gives it the same tools (Herald's MCP server), rules and container, and hands the task to
// the next one when it hits its usage limit, its model service fails or its safeguards refuse a turn.
// Entry points: loadHarnesses (startup), pickHarness (which one runs a task), handleFailure (after a failed run: a
// takeover or a later retry), keyRefused (a relay saw the key refused), harnessView / saveHarnessConnection and the
// order / model / effort setters (dashboard and owner_config).
import {mountIsolated} from './isolate.ts';
import {requireCompatible} from './version.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import type {FastifyInstance} from 'fastify';
import {db, credential, getSetting, setSetting, now, event, collabSettings} from './store.ts';
import {TZ_LABEL, localTime, profile} from './profile.mjs';
import {takeoverLines, registerConnectors, type ConnectorDef, type Setting} from './extensions.ts';
import {ownerInbox} from './broker/desk.ts';
import {enqueue} from './conversation/collab.ts';

/** What a task is, for picking its model and effort: work, Q&A, background (knowledge passes, overheard rounds),
 *  a friend's CLI request, or an overheard round in a quiet group (a cheap model decides whether to speak). */
export type Role = 'work' | 'qa' | 'light' | 'cli' | 'quiet';
export const ROLES: Role[] = ['work', 'qa', 'light', 'cli', 'quiet'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** One field of a harness's model connection, as the dashboard form shows it. */
export interface HarnessField {
 key: string, label: string, secret?: boolean, type?: 'text' | 'number', required?: boolean, placeholder?: string, help?: string,
}

export interface Harness {
 /** = folder name; stored in tasks.executor. */
 id: string;
 label: string;
 description?: string;
 /** The model connection, stored sealed as credential('private', kind). Harnesses that log in instead (a subscription)
  *  leave it out and report readiness from their own login state. */
 connection?: {kind: string, fields: HarnessField[]};
 /** Models. perRole: a model per task role (settings harnessModels[id]); otherwise every role uses the connection's
  *  `model` field. defaults: per role (or `work` for all). */
 models?: {perRole?: boolean, defaults?: Partial<Record<Role, string>>, suggestions?: string[], pattern?: RegExp};
 /** The model for a role in a scene, when it is not simply the setting / connection model (e.g. a scene's own connection). */
 model?(space: string, role: Role): string | undefined;
 /** Extra fields for the runner's input (e.g. the model's context window). */
 input?(task: any, space: string): Record<string, any>;
 /** Where the agent loop runs. container: core runs `docker run -i … node <runner>` with the input on stdin (the
  *  harness folder is mounted at /opt/worker/harnesses/<id>/, next to the image's node_modules). host: core starts the
  *  container as a shell, prepares /session, then spawns `node <driver>` on the host with the input on stdin. */
 launch: {where: 'container', runner: string} | {where: 'host', driver: string};
 /** Whether it is configured and may run now (logged in, key present). Being down or over its limit is tracked by the core. */
 ready(): {ok: boolean, reason?: string};
 /** Extra lines for the dashboard / owner_config executor status. */
 status?(): Record<string, any>;
 /** Lines for the chat /状态 reply (usage, quota). */
 statusLines?(): string[];
 /** This conversation already has a native session of this harness (so it resumes it and needs no hand-over text). */
 hasSession(home: string, key: string): boolean;
 /** Whether a fresh native session gets the hand-over text of earlier turns (default true). */
 handoff?: boolean;
 /** The run hit a usage limit: when it resets (ISO), from its error or its last words. */
 limitReset?(error: string, lastSaid: string): string | null;
 /** The model's own safeguards refused the turn: another harness should take it. */
 refused?(error: string): boolean;
 /** The account itself can't run now (login expired, subscription unpaid): a short reason, else null. The harness
  *  leaves the rotation for a while (AUTH_PAUSE_MS) and the task goes on with the next one. */
 authFailed?(error: string): string | null;
 /** Its model calls go through a broker relay that records them in `usage` (so a failed run can be traced to the model service). */
 relayed?: boolean;
 /** Its model relay paths (exact, or a prefix ending in /): CLI tasks may reach them too. */
 relayRoutes?: string[];
 /** Broker routes (model relays). */
 brokerRoutes?(app: FastifyInstance, ctx: {worker: (req: any, allowCheckpoint?: boolean) => any}): void;
 /** Dashboard API routes (login flows). */
 routes?(app: FastifyInstance): void;
 /** Cards on the 连接 page (e.g. an account login), registered like extensions' cards (order defaults to first). */
 connectors?: Record<string, ConnectorDef>;
 /** owner_config settings keys of this harness. */
 settings?: Record<string, Setting>;
 /** Summarise an idle session of its own while the prompt cache is warm (optional). */
 compact?(job: {
  sessionKey: string, space: string, mode: string, instructions: string, maxOutputTokens: number, onDone: (ok: boolean) => void,
 }): any;
 /** The process name that marks a host driver still running after a control-service restart. */
 driverMarker?: string;
}
export type LoadedHarness = Harness & {dir: string};

const ROOT = resolve('harnesses');
const harnesses = new Map<string, LoadedHarness>();
export const allHarnesses = () => [...harnesses.values()];
export const harnessOf = (id: string | null | undefined) => (id && harnesses.get(id)) || null;
export const harnessLabel = (id: string) => harnessOf(id)?.label || id;

/** The harness folders under harnesses/: not hidden (. or _), with a harness.ts. */
function harnessDirs(): string[] {
 if (!existsSync(ROOT)) return [];
 return readdirSync(ROOT, {withFileTypes: true})
  .filter(d => d.isDirectory() && !/^[._]/.test(d.name) && existsSync(join(ROOT, d.name, 'harness.ts')))
  .map(d => join(ROOT, d.name));
}
/** A harness folder's harness.json; throws when it is missing or not JSON. */
function readManifest(dir: string) {
 try {
  return JSON.parse(readFileSync(join(dir, 'harness.json'), 'utf8'));
 } catch {
  throw new Error('缺少或无法解析 harness.json');
 }
}
/** Loads harnesses/<id>/harness.ts (profile.harnesses, when set, lists which), plus folders in HERALD_HARNESSES. */
export async function loadHarnesses() {
 const want: string[] | null = Array.isArray((profile as any).harnesses) ? (profile as any).harnesses : null;
 const dirs = harnessDirs();
 const extra = String(process.env.HERALD_HARNESSES || '').split(/[,:]/).filter(Boolean).map(d => resolve(d));
 for (const dir of [...dirs.filter(d => !want || want.includes(d.split('/').pop()!)), ...extra]) {
  try {
   const manifest = readManifest(dir);
   if (manifest.name !== dir.split('/').pop() || !/^\d+\.\d+\.\d+/.test(String(manifest.version))) {
    throw new Error('harness.json 要有 name（= 文件夹名）和 version（x.y.z）');
   }
   const warn = requireCompatible(manifest);
   if (warn) console.warn(`[harness ${dir.split('/').pop()}] ${warn}`);
   const h: Harness = (await import(pathToFileURL(join(dir, 'harness.ts')).href)).default;
   if (!h?.id || h.id !== dir.split('/').pop()) throw new Error(`id 必须与文件夹名一致（${h?.id}）`);
   if (harnesses.has(h.id)) throw new Error('重名');
   harnesses.set(h.id, {...h, dir});
   if (h.connectors) {
    const cards = Object.entries(h.connectors).map(([id, c]) => [id, {order: 'first' as const, ...c}]);
    registerConnectors(Object.fromEntries(cards));
   }
  } catch (e: any) {
   console.error('[harness]', dir, String(e?.message || e).slice(0, 300));
  }
 }
 console.log('[harnesses]', [...harnesses.keys()].join(', '));
}

// ---- state: the owner's order, harnesses taken out of rotation (key refused), harnesses over their usage limit.
/** A standing assignment from the owner: tasks of one matter (a chat, a topic, keywords) go to one harness. */
/** roles: the kinds of work it covers (taskRole: work, qa, light = overheard rounds, cli = friends' requests, quiet). */
export type Route = {id: string, name: string, use: string, source?: string, chat?: string, thread?: string, words?: string[], roles?: Role[], created: string};
type State = {order: string[], down: Record<string, {reason: string, since: string, cred: string}>, limited: Record<string, string>, routes: Route[]};
const state = (): State => ({order: [], down: {}, limited: {}, routes: [], ...(getSetting('harnesses', {}) || {})});
const save = (s: State) => setSetting('harnesses', s);
/** The order the owner chose: the first available one runs new tasks, the rest take over in turn. Registered harnesses
 *  missing from the stored order come last. */
export function harnessOrder(): string[] {
 const stored = state().order.filter(id => harnesses.has(id));
 return [...stored, ...[...harnesses.keys()].filter(id => !stored.includes(id))];
}
export function setHarnessOrder(order: string[]) {
 const bad = order.filter(id => !harnesses.has(id));
 if (bad.length) throw Object.assign(new Error(`没有这个执行器：${bad.join('、')}`), {statusCode: 400});
 save({...state(), order: [...new Set(order)]});
}
/** When the harness's model connection credential was last saved ('' when it has none). */
const credUpdated = (h: Harness) => {
 if (!h.connection) return '';
 const row = db.prepare("SELECT updated FROM credentials WHERE space_id='private' AND kind=?").get(h.connection.kind) as any;
 return String(row?.updated || '');
};
/** Out of rotation because its model service refused the key; back when the credential is replaced or a call settles. */
export function harnessDown(id: string) {
 const h = harnessOf(id), d = state().down[id];
 return h && d && d.cred === credUpdated(h) ? d : null;
}
/** Marks a harness down; true only the first time (so the owner is told once). */
export function markHarnessDown(id: string, reason: string) {
 const h = harnessOf(id);
 if (!h || harnessDown(id)) return false;
 const s = state();
 s.down[id] = {reason, since: now(), cred: credUpdated(h)};
 save(s);
 return true;
}
export function clearHarnessDown(id: string) {
 const s = state();
 if (!s.down[id]) return;
 delete s.down[id];
 save(s);
}
/** Over its usage limit until this time (ISO), or null. */
export function limitedUntil(id: string) {
 const u = state().limited[id];
 return u && Date.parse(u) > Date.now() ? u : null;
}
export function setLimited(id: string, until: string) {
 const s = state();
 s.limited[id] = until;
 save(s);
}
export const ready = (id: string) => {
 const h = harnessOf(id);
 return !!h && h.ready().ok && !harnessDown(id);
};
/** Can take a task right now: ready, not down, not over its limit. */
export const available = (id: string) => ready(id) && !limitedUntil(id);
/** Runs new tasks: the first ready harness in the owner's order (or the first in the order when none is). */
export function mainHarness(): string {
 const o = harnessOrder();
 return o.find(ready) || o[0] || '';
}
/** Who takes a task over from `from`: the next available harness in the order, else none. */
export function takeover(from: string): string | null {
 return harnessOrder().find(id => id !== from && available(id)) || null;
}
/** Whether any harness can run a task right now (background work is not created when none can). */
export const canRunTasks = () => harnessOrder().some(available);

/** A harness by id or by a name the owner would say ("claude", "Codex"). */
export function findHarness(name: string): string | null {
 const q = String(name || '').trim().toLowerCase();
 if (!q) return null;
 if (harnesses.has(q)) return q;
 const all = [...harnesses.values()];
 const hit = all.find(h => h.label.toLowerCase() === q) || all.find(h => h.label.toLowerCase().includes(q) || q.includes(h.id));
 return hit?.id || null;
}

// ---- routes: the owner's standing assignments ("工作台的接入以后都交给 Codex")
export const routes = (): Route[] => state().routes.filter(r => harnesses.has(r.use));
/** Adds or replaces (same name) a route; it needs at least one condition. */
export function addRoute(r: Omit<Route, 'id' | 'created'>): Route {
 const words = (r.words || []).map(w => String(w).trim()).filter(Boolean).slice(0, 12);
 const roles = [...new Set(r.roles || [])];
 const bad = roles.filter(x => !ROLES.includes(x));
 if (bad.length) throw Object.assign(new Error(`没有这种工作类型：${bad.join('、')}（可选 ${ROLES.join(' / ')}）`), {statusCode: 400});
 if (!r.source && !r.chat && !r.thread && !words.length && !roles.length) throw Object.assign(new Error('路由至少要有一个条件：source、chat、thread、words 或 roles'), {statusCode: 400});
 const s = state(), name = String(r.name || r.source || words[0] || r.chat || roles.join('+') || '').slice(0, 60);
 const route: Route = {id: Math.random().toString(36).slice(2, 8), name, use: r.use, created: now(),
  ...(r.source ? {source: r.source} : {}), ...(r.chat ? {chat: r.chat} : {}), ...(r.thread ? {thread: r.thread} : {}), ...(words.length ? {words} : {}),
  ...(roles.length ? {roles} : {})};
 save({...s, routes: [...s.routes.filter(x => x.name !== name), route]});
 return route;
}
export function removeRoute(idOrName: string) {
 const s = state(), left = s.routes.filter(r => r.id !== idOrName && r.name !== idOrName);
 if (left.length === s.routes.length) throw Object.assign(new Error(`没有这条路由：${idOrName}`), {statusCode: 404});
 save({...s, routes: left});
}
/** The route a task falls under: every condition it names must hold (source = the extension or platform that made the
 *  task, e.g. acme-intake; chat, topic, any one of its words in the title or
 *  the end of the prompt, where the request itself is; the earlier part is chat history that would match too broadly).
 *  Background passes (knowledge, compaction) follow their conversation instead. role: the task's kind of work, for
 *  routes by kind ("杂活交给 Codex"); a route with roles never matches when it is unknown. */
export function routeFor(t: any, origin: any, role?: Role): Route | null {
 if (t.mode === 'distill' || origin?.background) return null;
 const text = `${t.title || ''}\n${String(t.prompt || '').slice(-800)}`.toLowerCase();
 return routes().find(r => (!r.source || origin?.extension === r.source || origin?.platform === r.source) && (!r.chat || origin?.chatId === r.chat) && (!r.thread || origin?.threadId === r.thread)
  && (!r.words?.length || r.words.some(w => text.includes(w.toLowerCase())))
  && (!r.roles?.length || (!!role && r.roles.includes(role)))) || null;
}

/** Which harness runs this task: one pinned for it (the owner's "this one on Codex", CLI --executor, a knowledge pass that
 *  must use its conversation's harness, a takeover), else the owner's route for its matter, else the main one; when that
 *  one can't run now, the next available one. A wake or resume does not stick to the harness it ran on last: a stand-in
 *  that took over during an outage would otherwise keep the task after the main one is back (the hand-over note carries
 *  the conversation). */
export function pickHarness(t: any, role?: Role): {id: string, problem?: string} {
 let origin: any = {};
 try {
  origin = JSON.parse(t.origin || '{}');
 } catch {}
 const pin = String(origin.executor || ''), route = harnessOf(pin) ? null : routeFor(t, origin, role);
 // Not the harness that ran last (t.executor): that would keep recurring tasks on a failover's stand-in for good after
 // the main harness came back. A run that failed over carries its own pin.
 const chosen = harnessOf(pin) ? pin : route ? route.use : mainHarness();
 if (available(chosen)) return {id: chosen};
 const next = takeover(chosen);
 if (next) return {id: next};
 return {id: chosen, problem: pickProblem(chosen)};
}
/** Why the chosen harness can't run the task with none to take over ('' when it is something else, e.g. its limit). */
function pickProblem(chosen: string): string {
 const h = harnessOf(chosen);
 if (!h) return '没有可用的执行器';
 if (harnessDown(chosen)) return `${h.label} 的模型 key 被拒，且没有可接手的执行器`;
 if (!h.ready().ok) return `${h.label}：${h.ready().reason || '未配置'}，且没有可接手的执行器`;
 return '';
}

/** Tells the owner (a notice in his inbox), when he has one. */
function noticeOwner(taskId: string, text: string) {
 enqueue(ownerInbox(), text, {kind: 'notice', taskId});
}

/** A relay saw the model service refuse the key itself (expired plan, bad key, no funds: 401/402/403): the harness
 *  leaves the rotation until its key is replaced or a call settles, and the owner is told once. Other refusals
 *  (overload, bad request) change nothing. */
export function keyRefused(id: string, status: number, text: string, space: string, task: string) {
 const keyStatus = [401, 402, 403].includes(status);
 if (!keyStatus && !/plan_expired|invalid[_ ]?(api[_ ]?)?key/i.test(text)) return;
 const code = (/"code"\s*:\s*"([^"]{1,60})"/.exec(text)?.[1]) || String(status);
 if (!markHarnessDown(id, `${status} ${code}`)) return;
 const l = harnessLabel(id);
 event('error', `${l} 的模型 key 被拒（${status} ${code}），已停用，换 key 后自动恢复`, space, task);
 noticeOwner(task, `${l} 的模型 key 被拒（${status} ${code}），已暂停使用 ${l}，任务改由其他执行器接手（都不可用时等额度恢复后重跑）。换上新 key 后自动恢复。`);
}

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
const label = (id: string) => harnessLabel(id);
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

// ---- settings and status contributed by harnesses
export const harnessRelayRoutes = () => allHarnesses().flatMap(h => h.relayRoutes || []);
export function harnessSettings(): Record<string, Setting> {
 return Object.assign({}, ...allHarnesses().map(h => h.settings || {}));
}
export function mountHarnessRoutes(app: FastifyInstance) {
 for (const h of allHarnesses()) if (h.routes) mountIsolated(app, `harness ${h.id}`, s => h.routes!(s));
}
export function mountHarnessBrokerRoutes(app: FastifyInstance, ctx: {worker: (req: any, allowCheckpoint?: boolean) => any}) {
 for (const h of allHarnesses()) if (h.brokerRoutes) mountIsolated(app, `harness ${h.id}`, s => h.brokerRoutes!(s, ctx));
}
/** One row per harness for the dashboard and owner_config executor. */
export function harnessView() {
 const order = harnessOrder(), main = mainHarness();
 return order.map(id => {
  const h = harnessOf(id)!, r = h.ready();
  const c = h.connection ? credential('private', h.connection.kind) : null;
  const fieldView = (f: HarnessField) => ({...f, saved: !!c?.[f.key], value: f.secret ? undefined : c?.[f.key] ?? null});
  return {
   id, label: h.label, description: h.description || '', main: id === main, ready: r.ok, reason: r.reason || null,
   down: harnessDown(id), limitedUntil: limitedUntil(id),
   launch: h.launch.where, perRole: !!h.models?.perRole, suggestions: h.models?.suggestions || [],
   models: Object.fromEntries(ROLES.map(role => [role, harnessModel(id, role)])),
   connection: h.connection ? {kind: h.connection.kind, fields: h.connection.fields.map(fieldView)} : null,
   status: h.status?.() || {},
  };
 });
}
/** Saves a harness's model connection (secret fields left empty keep their saved value). */
export function saveHarnessConnection(id: string, body: any, save: (space: string, kind: string, value: any) => void) {
 const h = harnessOf(id);
 if (!h?.connection) throw Object.assign(new Error('这个执行器没有模型连接可配置'), {statusCode: 400});
 const old = credential('private', h.connection.kind) || {}, next: any = {...old};
 for (const f of h.connection.fields) {
  const v = body?.[f.key];
  if (v === undefined || (f.secret && v === '')) continue;
  next[f.key] = f.type === 'number' ? (v === '' || v === null ? undefined : Number(v)) : String(v).trim();
  if (f.type === 'number' && next[f.key] !== undefined && !Number.isFinite(next[f.key])) {
   throw Object.assign(new Error(`${f.label} 要是数字`), {statusCode: 400});
  }
 }
 for (const f of h.connection.fields) {
  if (f.required && (next[f.key] === undefined || next[f.key] === '')) throw Object.assign(new Error(`缺少 ${f.label}`), {statusCode: 400});
 }
 save('private', h.connection.kind, next);
 clearHarnessDown(id);
 event('config', `本人更新了 ${h.label} 的模型连接`);
}

