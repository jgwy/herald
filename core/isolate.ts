// Plug-in isolation: one channel, extension or harness that cannot start its routes must not take the service down.
// Each plug-in's routes go into a Fastify scope of their own. A route that clashes with one already registered (the
// core's, another plug-in's, or its own) is parked under /__failed/… instead of failing the server, and a plug-in whose
// route function throws stops there; either way the plug-in is marked failed, every route it registered (on the
// dashboard service and the broker alike) answers 503, the reason is logged and recorded as an event, and whoever owns
// the plug-in (extensions.ts) is told so it can unload the rest. Other plug-ins and the core keep running.
import type {FastifyInstance} from 'fastify';

/** Plug-ins that failed ("extension x", "channel y", "harness z") → why. */
export const failedPlugins = new Map<string, string>();
const listeners: ((label: string, why: string) => void)[] = [];
/** Called once for every plug-in that fails. */
export function onPluginFailed(f: (label: string, why: string) => void) { listeners.push(f); }

/** Marks a plug-in failed (first reason wins), logs it and tells the listeners. */
export function failPlugin(label: string, why: string) {
 if (failedPlugins.has(label)) return;
 failedPlugins.set(label, why);
 console.error(`[${label}] ${why}`);
 // The event dispatcher itself loads channel and extension registries.
 void import('./db/events.ts').then(({event}) =>
  event('error', `${label} 未启用：${why}`.slice(0, 600))).catch(() => {});
 for (const f of listeners) { try { f(label, why); } catch {} }
}

let parked = 0;
/** Registers a plug-in's routes in their own scope (opts: Fastify register options, e.g. a prefix). */
export function mountIsolated(app: FastifyInstance, label: string, register: (scope: FastifyInstance) => unknown, opts: Record<string, any> = {}) {
 app.register(async scope => {
  scope.addHook('onRoute', r => {
   const methods = ([] as string[]).concat(r.method as any);
   if (!methods.some(m => app.hasRoute({method: m as any, url: r.url}))) return;
   failPlugin(label, `路由冲突：${methods.filter(m => m !== 'HEAD').join(',') || 'HEAD'} ${r.url} 已被注册`);
   r.url = (r as any).path = `/__failed/${++parked}`;
  });
  scope.addHook('onRequest', async (_req, reply) => {
   if (failedPlugins.has(label)) return reply.code(503).send({error: `${label} 未启用（启动时出错，见运行事件）`});
  });
  try {
   const result = register(scope);
   // app.get(...) returns Fastify itself, a thenable that waits for this registration.
   if (result instanceof Promise) await result;
  } catch (e: any) { failPlugin(label, `注册路由出错：${String(e?.message || e).slice(0, 300)}`); }
 }, opts);
}
