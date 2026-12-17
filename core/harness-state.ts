// Which harness runs a task: the owner's order, harnesses out of rotation (key refused) or over their usage limit,
// his standing routes ("工作台的接入以后都交给 Codex") and pickHarness. Part of the harness facade (harness.ts).
import {db, getSetting, setSetting, now, event} from './store.ts';
import {ownerInbox} from './broker/desk.ts';
import {enqueue} from './conversation/collab.ts';
import {type Harness, ROLES, type Role, harnessLabel, harnessOf, harnesses} from './harness-registry.ts';
// ---- state: the owner's order, harnesses taken out of rotation (key refused), harnesses over their usage limit.
/** A standing assignment from the owner: tasks of one matter (a chat, a topic, keywords) go to one harness. */
/** roles: the kinds of work it covers (taskRole: work, qa, light = overheard rounds, cli = friends' requests, quiet). */
export type Route = {id: string, name: string, use: string, source?: string, chat?: string, thread?: string, words?: string[], roles?: Role[], created: string};
type State = {order: string[], down: Record<string, {reason: string, since: string, cred: string}>, limited: Record<string, string>, routes: Route[]};
const state = (): State => ({order: [], down: {}, limited: {}, routes: [], ...(getSetting('harnesses', {}) || {})});
export const save = (s: State) => setSetting('harnesses', s);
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
export function noticeOwner(taskId: string, text: string) {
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
