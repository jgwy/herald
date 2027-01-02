import {randomUUID} from 'node:crypto';
import {localeForOrigin, t as tr, translate} from './i18n/server.ts';
// Which harness runs a task: the owner's order, harnesses out of rotation (key refused) or over their usage limit,
// his standing routes ("工作台的接入以后都交给 Codex") and pickHarness. Part of the harness facade (harness.ts).
import {db, getSetting, setSetting, now, event} from './store.ts';
import {spaceOwnerDestination} from './conversation/owner-destination.ts';
import {wakeOutbox} from './db/outbox-wake.ts';
import {extensions, extensionSelectHarness, extensionSelectExecutionProfile} from './extensions.ts';
import {executionBinding, executionCredentialKind, executionKey, executionSnapshot, matchesExecution,
 type ExecutionProfile, type ExecutionProvider} from './execution/profiles.ts';
import {type Harness, ROLES, type Role, harnessLabel, harnessOf, harnesses} from './harness-registry.ts';
// ---- state: the owner's order, harnesses taken out of rotation (key refused), harnesses over their usage limit.
/** A standing assignment from the owner: tasks of one matter (a chat, a topic, keywords) go to one harness. */
/** Optional execution role filter. Omit it to match any role. */
export type Route = {id: string, name: string, use: string, source?: string, chat?: string, thread?: string, words?: string[], roles?: Role[], created: string};
type State = {order: string[], down: Record<string, {reason: string, since: string, cred: string}>, limited: Record<string, string>, routes: Route[], denyRoles?: Record<string, Role[]>};
const state = (): State => ({order: [], down: {}, limited: {}, routes: [], denyRoles: {}, ...(getSetting('harnesses', {}) || {})});
export {state as harnessState};
export const save = (s: State) => setSetting('harnesses', s);
/** Roles a harness is barred from automatically handling (e.g. herald ask = 'cli'). Explicit owner pins still work. */
export const denyRolesOf = (id: string, s = state()): Role[] => [...(s.denyRoles?.[id] || [])];
export const allowsRole = (id: string, role?: Role, s = state()) => !role || !(s.denyRoles?.[id] || []).includes(role);
export function setDenyRoles(id: string, roles: Role[]) {
 if (!harnesses.has(id)) throw Object.assign(new Error(`没有这个执行器：${id}`), {statusCode: 400});
 const clean = [...new Set(roles)];
 const bad = clean.filter(r => !ROLES.includes(r));
 if (bad.length) throw Object.assign(new Error(`没有这种工作类型：${bad.join('、')}（可选 ${ROLES.join(' / ')}）`), {statusCode: 400});
 const s = state(), next = {...(s.denyRoles || {})};
 if (clean.length) next[id] = clean; else delete next[id];
 save({...s, denyRoles: next});
}
/** The order the owner chose: the first available one runs new tasks, the rest take over in turn. Registered harnesses
 *  missing from the stored order come last. */
export function harnessOrder(s = state()): string[] {
 const stored = s.order.filter(id => harnesses.has(id));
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
export function harnessDown(id: string, s = state()) {
 const h = harnessOf(id), d = s.down[id];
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
export function limitedUntil(id: string, s = state()) {
 const u = s.limited[id];
 return u && Date.parse(u) > Date.now() ? u : null;
}
export function setLimited(id: string, until: string) {
 const s = state();
 s.limited[id] = until;
 save(s);
}
export function clearLimited(id: string) {
 const s = state();
 if (!s.limited[id]) return;
 delete s.limited[id];
 save(s);
}
export const ready = (id: string, s = state()) => {
 const h = harnessOf(id);
 return !!h && h.ready().ok && !harnessDown(id, s);
};
/** Can take a task right now: ready, not down, not over its limit. */
export const available = (id: string, s = state()) => !limitedUntil(id, s) && ready(id, s);
/** Runs new tasks: the first ready harness in the owner's order (optionally respecting role exclusions). */
export function mainHarness(role?: Role, s = state()): string {
 const order = harnessOrder(s);
 const allowed = order.filter(id => allowsRole(id, role, s));
 return allowed.find(id => available(id, s)) || allowed.find(id => ready(id, s)) || allowed[0] || order.find(id => ready(id, s)) || order[0] || '';
}
/** Who takes a task over from `from`: the next available harness in the order that allows `role`, else none. */
export function takeover(from: string, role?: Role, s = state()): string | null {
 return harnessOrder(s).find(id => id !== from && allowsRole(id, role, s) && available(id, s)) || null;
}
/** Earliest eligible reset. A cooling account cannot be issued a new job immediately. */
export function firstCooling(role?: Role, exclude = '', s = state(), pinned?: string) {
 let first: {id: string; retryAt: string} | undefined;
 for (const id of harnessOrder(s)) {
  const until = limitedUntil(id, s);
  if (!until || id === exclude || (id !== pinned && !allowsRole(id, role, s)) || !ready(id, s)) continue;
  if (!first || Date.parse(until) < Date.parse(first.retryAt)) first = {id, retryAt:until};
 }
 return first;
}
/** Whether any harness can run a task right now (background work is not created when none can). */
export function canRunTasks() {
 const s = state();
 if (harnessOrder(s).some(id => available(id, s))) return true;
 const pool = executionSnapshot();
 return pool.profiles.some(p => executionProfileStatus(p, pool, s).ready);
}

/** Optional deployment policy. Candidate IDs are scoped by the host, never taken from policy output. */
export type ExecutionSelectionPolicy = (input: Readonly<{
 space: string; role: Role; mode: string; candidates: readonly string[];
 /** When set, candidates are profile IDs belonging to this harness. */
 harness?: string;
}>) => string | undefined;
let policy: ExecutionSelectionPolicy | undefined;
export function registerExecutionSelectionPolicy(select: ExecutionSelectionPolicy) {
 if (policy && policy !== select) throw Error('An execution policy is already registered');
 policy = select;
}

function automatic(task: any, role?: Role) {
 if (!policy || !role || !task.space_id || task.space_id === 'guest' || task.attempts || task.session_id ||
     (task.mode !== 'work' && task.mode !== 'qa')) return false;
 try {
  const o = JSON.parse(task.origin || '{}');
  if (o.executor || o.executorAuto || o.test || o.connectionGrantId || o.platform === 'hook' ||
      o.cli || o.implicit || o.background || o.internal || o.ownerAnswerId) return false;
  const previous = task.session_key && getSetting('sessionRuns', {})?.[task.session_key];
  return !previous || (previous.spaceId != null && previous.spaceId !== task.space_id);
 } catch { return false; }
}

function choose(task: any, role: Role, candidates: string[], harness?: string) {
 if (policy && candidates.length > 1) {
  try {
   const pick = policy({space: task.space_id, role, mode: task.mode, candidates: Object.freeze([...candidates]), harness});
   if (typeof pick === 'string' && candidates.includes(pick)) return pick;
   if (pick != null && typeof pick !== 'string') void Promise.resolve(pick).catch(() => {});
  } catch { /* A policy failure leaves the configured order intact. */ }
 }
 return candidates[0];
}

/** One synchronous selection reads a single settings snapshot, regardless of candidate count. */
export function selectAvailable(task: any, role?: Role, exclude = '', s = state()): string | null {
 const external = extensions.some(e => e.selectHarness);
 if (!external && (exclude || !automatic(task, role))) return takeover(exclude, role, s);
 const candidates = harnessOrder(s).filter(id => id !== exclude && allowsRole(id, role, s) && available(id, s));
 if (!candidates.length) return null;
 return external ? extensionSelectHarness(task, role || 'work', candidates) || candidates[0]
  : choose(task, role!, candidates);
}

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
export const routes = (s = state()): Route[] => s.routes.filter(r => harnesses.has(r.use));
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
export function routeFor(t: any, origin: any, role?: Role, s = state()): Route | null {
 if (t.mode === 'distill' || origin?.background) return null;
 const text = `${t.title || ''}\n${String(t.prompt || '').slice(-800)}`.toLowerCase();
 return routes(s).find(r => (!r.source || origin?.extension === r.source || origin?.platform === r.source) && (!r.chat || origin?.chatId === r.chat) && (!r.thread || origin?.threadId === r.thread)
  && (!r.words?.length || r.words.some(w => text.includes(w.toLowerCase())))
  && (!r.roles?.length || (!!role && r.roles.includes(role)))) || null;
}

type HarnessPick = {id: string, problem?: string, profile?: ExecutionProfile, protocol?: ExecutionProvider['protocol'], binding?: string, retryAt?: string};

/** Which harness runs this task: one pinned for it (the owner's "this one on Codex", CLI --executor, a knowledge pass that
 *  must use its conversation's harness, a takeover), else the owner's route for its matter, else the main one; when that
 *  one can't run now, the next available one. A wake or resume does not stick to the harness it ran on last: a stand-in
 *  that took over during an outage would otherwise keep the task after the main one is back (the hand-over note carries
 *  the conversation). */
export function pickHarness(t: any, role?: Role): HarnessPick {
 let origin: any = {};
 try {
  origin = JSON.parse(t.origin || '{}');
 } catch {}
 const s = state();
 const pin = harnessOf(String(origin.executor || ''))?.id;
 const preferred = pin || routeFor(t, origin, role, s)?.use;
 // Explicit pins override exclusions. Automatic failover pins must still honor the current role.
 const ownerPin = pin && !origin.executorAuto;
 const resume = origin.executorAuto ? origin.executorProfileAuto : t.mode === 'distill' ? origin.resumeProfile : undefined;
 const tried = origin.executorAuto && t.execution_tried ? JSON.parse(t.execution_tried) : [];
 const strict = origin.cli && origin.test && origin.executor && !origin.executorAuto;
 if (strict && !pin) return {id: String(origin.executor), problem: tr('Unknown test harness.', '指定的测试执行器不存在。')};
 const assigned = pickExecution(t, role || 'work', preferred, !!ownerPin, tried, s, resume);
 // A diagnostic must never silently run on another harness, including inside a profile pool.
 if (strict && pin && (assigned ? assigned.id !== pin || assigned.problem : !available(pin, s))) {
  return {id: pin, problem: tr('The selected test harness {id} is unavailable. Automatic takeover is disabled for this test.',
   '指定的测试执行器 {id} 不可用，本次测试不会自动切换执行器。',{id:pin})};
 }
 if (assigned) return assigned;
 if (origin.executorAuto && t.execution_profile) return {id: pin || '', problem: tr("The handoff profile has been removed.", "接手任务的执行档案已移除")};
 if (preferred && (ownerPin || allowsRole(preferred, role, s)) && available(preferred, s)) return {id: preferred};
 const next = selectAvailable(t, role, preferred, s);
 if (next) return {id: next};
 const cooling = firstCooling(role, '', s, ownerPin ? pin : undefined);
 if (cooling) return cooling;
 const chosen = preferred || mainHarness(role, s);
 if (!ownerPin && !allowsRole(chosen, role, s)) return {id: chosen, problem: tr("No harness permits this task role.", "没有允许执行此任务类型的执行器")};
 return {id: chosen, problem: pickProblem(chosen)};
}
/** Why the chosen harness can't run the task with none to take over ('' when it is something else, e.g. its limit). */
function pickProblem(chosen: string): string {
 const h = harnessOf(chosen);
 if (!h) return tr("No harness is available.", "没有可用的执行器");
 if (harnessDown(chosen)) return tr("{label} model key was rejected. No other harness is available.", "{label} 的模型 key 被拒，且没有可接手的执行器", {label: h.label});
 if (!h.ready().ok) return tr("{label}: {second}. No other harness is available.", "{label}：{second}，且没有可接手的执行器", {label: h.label, second: h.ready().reason || tr('Not configured','未配置')});
 return '';
}

type OwnerNotifier = (taskId: string, text: string) => void;
let ownerNotifier: OwnerNotifier | null = null;
/** Registers a custom handler for owner notices emitted by harness state or failover. */
export function setHarnessOwnerNotifier(fn: OwnerNotifier | null) {
 ownerNotifier = fn;
}

/** Tells the owner (a notice in his inbox), when he has one. */
export function noticeOwner(taskId: string, text: string) {
 if (ownerNotifier) {
  ownerNotifier(taskId, text);
  return;
 }
 const task: any = taskId && db.prepare("SELECT id,space_id,json_extract(origin,'$.test') testing FROM tasks WHERE id=?").get(taskId);
 if (task?.testing) {
  event('cli_message', text, task.space_id || null, taskId);
  return;
 }
 const origin=spaceOwnerDestination();
 if(!origin)return;
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind) VALUES(?,?,?,?,?,'notice')")
  .run(randomUUID(), taskId || null, JSON.stringify(origin), text, now());
 wakeOutbox();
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
 event('error', tr("The model key for {l} was rejected ({status} {code}). Access will resume after key rotation.", "{l} 的模型 key 被拒（{status} {code}），已停用，换 key 后自动恢复", {l, status, code}), space, task);
 noticeOwner(task, translate(localeForOrigin({ownerDM:true}), "The model key for {l} was rejected ({status} {code}). {arg4} is paused until the key is replaced. The task will switch harnesses or retry when quota returns.", "{l} 的模型 key 被拒（{status} {code}），已暂停使用 {arg4}，任务改由其他执行器接手（都不可用时等额度恢复后重跑）。换上新 key 后自动恢复。", {l, status, code, arg4: l}));
}

// Each profile has a separate failure domain. A rejected key is retried after rotation, whereas
// a rate limit recovers on its own. Neither writes to the native harness's state.
const profileCredentialVersion = (provider: string) => {
 const row = db.prepare("SELECT updated FROM credentials WHERE space_id='private' AND kind=?").get(executionCredentialKind(provider));
 return provider + ':' + String(row?.updated || '');
};
export function executionDown(id: string, provider: string, s = state()) {
 const down = s.down[executionKey(id)];
 return down && down.cred === profileCredentialVersion(provider) ? down : null;
}
export function rejectExecutionKey(p: ExecutionProfile, status: number, space: string, task: string) {
 const s = state(), key = executionKey(p.id), cred = profileCredentialVersion(p.provider);
 if (s.down[key]?.cred === cred) return;
 s.down[key] = {since: now(), reason: 'HTTP ' + status, cred};
 save(s);
 event('error', tr("The provider rejected credentials for profile {id} (HTTP {status}). The profile is paused.", "执行档案 {id} 的服务商拒绝凭据（HTTP {status}），已暂停该档案", {id: p.id, status}), space, task);
}

type ProfileStatus = {ready: boolean, reason?: string, limitedUntil?: string, downSince?: string};
export function executionProfileStatus(p: ExecutionProfile, pool = executionSnapshot(), s = state()): ProfileStatus {
 const status = executionRouteStatus(p, pool, s);
 return status.ready && !pool.hasCredential(pool.providers.get(p.provider)!)
  ? {ready:false, reason:tr("No matching provider credentials.", "缺少匹配的服务商凭据")} : status;
}

// The relay reads the live credential itself immediately before the request.
export function executionRouteStatus(p: ExecutionProfile, pool: ReturnType<typeof executionSnapshot>, s = state()): ProfileStatus {
 const provider = pool.providers.get(p.provider);
 if (!pool.enabled(p)) return {ready: false, reason: tr("Disabled", "已停用")};
 if (!provider || !harnessOf(p.harness)?.executionProfiles?.includes(provider.protocol)) {
  return {ready: false, reason: tr("The harness is disabled or does not support this protocol.", "执行器未启用或不支持该协议")};
 }
 const down = executionDown(p.id, p.provider, s), until = limitedUntil(executionKey(p.id), s);
 if (down) return {ready: false, reason: tr("Credentials rejected", "凭据已被拒绝"), downSince: down.since};
 if (until) return {ready: false, reason: tr("Cooling down", "冷却中"), limitedUntil: until};
 return {ready: true};
}

/** Docker preparation can yield to a catalog edit before the task is claimed. Check the previous
 *  decision against current policy without invoking routing hooks a second time. */
export function executionStillAllowed(pick: HarnessPick, space: string, role: Role, beforeClaim?: {executor?: string; executorAuto?: boolean}) {
 const pool = executionSnapshot(), s = state();
 // A role restriction affects automatic dispatch; it must not revoke a running, explicitly pinned relay.
 if (beforeClaim && (beforeClaim.executorAuto || beforeClaim.executor !== pick.id) && !allowsRole(pick.id,role,s)) return false;
 if (!pick.profile) return !pool.profiles.some(p => matchesExecution(p,space,role)) && available(pick.id,s);
 const p = pool.byId.get(pick.profile.id);
 const provider = p && pool.providers.get(p.provider);
 return !!p && !!provider && matchesExecution(p, space, role) && executionBinding(p, provider) === pick.binding
  && executionProfileStatus(p, pool, s).ready;
}

/** A matching policy limits dispatch to its pool even when every credential is down. Native
 *  selection remains intact for roles and spaces with no policy. Plugins see only eligible candidates. */
export function pickExecution(task: any, role: Role, preferred?: string, ownerPin = false, tried: string[] = [], s = state(), resume?: string): HarnessPick | undefined {
 const pool = executionSnapshot();
 if (!pool.profiles.length) return;
 let scoped: ExecutionProfile | undefined;
 const selectProfile = extensions.some(e => e.selectExecutionProfile);
 const usePolicy = !selectProfile && !preferred && !resume && !tried.length && automatic(task, role);
 const skipped = tried.length ? new Set(tried) : null;
 const candidates = new Map<string, ExecutionProfile[]>();
 let retryAt: string | undefined;
 for (const p of pool.profiles) {
  if (!matchesExecution(p,task.space_id,role)) continue;
  scoped ??= p;
  const list = candidates.get(p.harness);
  // Without a selector only the first ready profile and an explicit resume target matter.
  if (list && !selectProfile && !usePolicy && p.id !== resume) continue;
  if (!list && !(ownerPin && preferred === p.harness) && !allowsRole(p.harness, role, s)) continue;
  const status = executionProfileStatus(p, pool, s);
  if (status.limitedUntil && (!retryAt || status.limitedUntil < retryAt)) retryAt = status.limitedUntil;
  if (!status.ready || skipped?.has(p.id)) continue;
  if (list) list.push(p);
  else candidates.set(p.harness, [p]);
 }
 if (!scoped) return;
 const ids = harnessOrder(s).filter(id => candidates.has(id));
 if (!ids.length) return {id: preferred || scoped.harness, problem: tr("No execution profile is available for this workspace and task role.", "当前空间和任务类型没有可用的执行档案"), retryAt};
 const id = preferred && candidates.has(preferred) ? preferred : extensionSelectHarness(task, role, ids) || ids[0];
 const list = candidates.get(id)!;
 const resumed = resume && list.find(p => p.id === resume);
 let p = resumed || list[0];
 if (!resumed && list.length > 1) {
  if (selectProfile) p = extensionSelectExecutionProfile(task, role, id, list, pool.providers);
  else if (usePolicy) {
   const pick = choose(task, role, list.map(p => p.id), id);
   p = list.find(candidate => candidate.id === pick)!;
  }
 }
 const provider = pool.providers.get(p.provider)!;
 return {id, profile: p, protocol: provider.protocol, binding: executionBinding(p, provider)};
}
