import {t as tr} from './i18n/server.ts';
// What harnesses add to settings, routes and the dashboard: their settings, relay and dashboard routes, the view of
// each harness and saving its model connection. Part of the harness facade (harness.ts).
import {mountIsolated} from './isolate.ts';
import {type FastifyInstance} from 'fastify';
import {credential, event, getSetting} from './store.ts';
import {type Setting} from './extensions.ts';
import {harnessModel} from './harness-failover.ts';
import {type HarnessField, ROLES, allHarnesses, harnessOf} from './harness-registry.ts';
import {clearHarnessDown, denyRolesOf, harnessDown, harnessOrder, harnessState, limitedUntil} from './harness-state.ts';
// ---- settings and status contributed by harnesses
export function harnessSettings(): Record<string, Setting> {
 return Object.assign({}, ...allHarnesses().map(h => h.settings || {}));
}
export function mountHarnessRoutes(app: FastifyInstance) {
 for (const h of allHarnesses()) if (h.routes) mountIsolated(app, `harness ${h.id}`, s => h.routes!(s));
}
export function mountHarnessBrokerRoutes(app: FastifyInstance, ctx: {worker: (req: any, opts?: boolean | {allowCheckpoint?: boolean; fresh?: boolean}) => any}) {
 for (const h of allHarnesses()) if (h.brokerRoutes) mountIsolated(app, `harness ${h.id}`, s => h.brokerRoutes!(s, ctx));
}
/** A single read of settings and readiness for each dashboard refresh. No cross-request cache. */
export function harnessDashboard() {
 const state = harnessState();
 const models = getSetting('harnessModels', {}) || {};
 const harnesses = harnessOrder(state).map(id => {
  const h = harnessOf(id)!, r = h.ready();
  const c = h.connection ? credential('private', h.connection.kind) : null;
  const snapshot = {models: models[id] || {}, connectionModel: c?.model};
  const fieldView = (f: HarnessField) => ({...f, saved: !!c?.[f.key], value: f.secret ? undefined : c?.[f.key] ?? null});
  const status = h.status?.() || {};
  const version = status.claudeVersion || status.agyVersion || status.codexVersion || status.version || null;
  return {
   id, label: h.label, description: h.description || '', main: false, ready: r.ok, reason: r.reason || null,
   down: harnessDown(id, state), limitedUntil: limitedUntil(id, state),
   launch: h.launch.where, perRole: !!h.models?.perRole, suggestions: h.models?.suggestions || [],
   denyRoles: denyRolesOf(id, state),
   models: Object.fromEntries(ROLES.map(role => [role, harnessModel(id, role, 'private', snapshot)])),
   connection: h.connection ? {kind: h.connection.kind, fields: h.connection.fields.map(fieldView)} : null,
   version,
   status,
  };
 });
 // Same priority as mainHarness() and takeover() without a role: available, then ready, then first.
 const ready = harnesses.filter(h => h.ready && !h.down);
 const available = ready.filter(h => !h.limitedUntil);
 const main = available[0] || ready[0] || harnesses[0];
 if (main) main.main = true;
 return {harnesses, provider: main?.id || '', fallback: available[1]?.id || null};
}
export function harnessView() {
 return harnessDashboard().harnesses;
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
 event('config', tr("The owner updated the model connection for {label}.", "本人更新了 {label} 的模型连接", {label: h.label}));
}
