// Mounting extensions' webhooks (with body and rate limits) and CLI routes, starting them, and the CLI client text
// they extend (cliText, cliScripts). Part of the extensions facade (extensions.ts).
import {t} from './i18n/context.ts';
import {failPlugin, mountIsolated} from './isolate.ts';
import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {type FastifyInstance} from 'fastify';
import {profile, utcLabel} from './profile.mjs';
import {installedExtensions, saveInstalled} from './ext-store.ts';
import {BOOT_OK_MS, checkNames, extensions, register, unregister} from './extension-loader.ts';
import {type CliContext, type ExtensionContext, type HeraldExtension, type LoadedExtension, type PluginSchedule} from './extension-types.ts';
import {localTime} from './profile.mjs';
export const HOOK_PREFIX = '/api/hooks/';
const HOOK_BODY_DEFAULT = 64 * 1024;
const HOOK_BODY_MIN = 1024;
const HOOK_BODY_MAX = 1024 * 1024;
const MAX_TRUSTED_BODY = 16 * 1024 * 1024;
const MAX_TRUSTED_RATE = 3600;
const HOOK_PER_MINUTE_DEFAULT = 60;
const HOOK_PER_MINUTE_MAX = 600;
const MINUTE_MS = 60000;

function clamp(value: any, min: number, max: number, fallback: number) {
 if (value === null || value === undefined) return fallback;
 const n = Number(value);
 if (!Number.isFinite(n)) return fallback;
 return Math.min(max, Math.max(min, Math.floor(n)));
}

// A plugin requests a budget, but only an operator may raise its ceiling. The same
// per-extension limits apply regardless of content type or the route options.
function hookPolicy(): Record<string, {bodyLimit?:number; perMinute?:number}> {
 let raw = profile.hookLimits;
 if (process.env.HERALD_HOOK_LIMITS) {
  try { raw = JSON.parse(process.env.HERALD_HOOK_LIMITS); }
  catch { throw new Error('HERALD_HOOK_LIMITS must be a JSON object keyed by extension name'); }
 }
 if (raw && (typeof raw !== 'object' || Array.isArray(raw))) throw new Error('Invalid hook limits');
 return raw || {};
}

export function hookLimits(e: HeraldExtension) {
 const policies = hookPolicy();
 const allowed = e.name && Object.hasOwn(policies, e.name) ? policies[e.name] : undefined;
 const maxBytes = clamp(allowed?.bodyLimit, HOOK_BODY_MIN, MAX_TRUSTED_BODY, HOOK_BODY_MAX);
 const maxRate = clamp(allowed?.perMinute, 1, MAX_TRUSTED_RATE, HOOK_PER_MINUTE_MAX);
 return {
  bodyLimit: clamp(e.hookLimits?.bodyLimit, HOOK_BODY_MIN, maxBytes, Math.min(maxBytes,HOOK_BODY_DEFAULT)),
  perMinute: clamp(e.hookLimits?.perMinute, 1, maxRate, Math.min(maxRate,HOOK_PER_MINUTE_DEFAULT)),
 };
}

/** Each extension's hooks in a scope of their own: raw bodies, its own body and rate limits, prefix /api/hooks/<name>. */
export function mountHooks(app: FastifyInstance) {
 for (const e of extensions) {
  if (!e.hooks) continue;
  const {bodyLimit, perMinute} = hookLimits(e);
  // In its own isolated scope like every plug-in route (core/isolate.ts): a hooks() that throws fails only this extension.
  mountIsolated(app, `extension ${e.name}`, scope => {
   // Raw bytes for every content type: the extension verifies a signature over exactly what was sent.
   scope.addHook('onRoute', route => {
    route.bodyLimit = Math.min(route.bodyLimit || bodyLimit, bodyLimit);
   });
   scope.removeAllContentTypeParsers();
   scope.addContentTypeParser('*', {parseAs: 'buffer', bodyLimit}, (_req, body, done) => done(null, body));
   // One fixed one-minute window per extension: a webhook sender may use many addresses, so a per-extension budget
   // is what protects the service (the global per-IP limit does not count hooks).
   let minute = 0;
   let count = 0;
   scope.addHook('onRequest', async (_req, reply) => {
    if (!extensionReady(e)) return reply.code(503).header('retry-after','1').send({
     error:t('Receiver unavailable. Retry shortly.','接收端尚未就绪，请稍后重试。'),
    });
    const current = Math.floor(Date.now() / MINUTE_MS);
    if (current !== minute) {
     minute = current;
     count = 0;
    }
    count += 1;
    if (count <= perMinute) return;
    const retryAfter = 60 - Math.floor(Date.now() / 1000) % 60;
    return reply.code(429).header('retry-after', String(retryAfter)).send({error:t('Too many requests.','请求过于频繁。')});
   });
   scope.addHook('preHandler', async req => {
    if (req.body === undefined || req.body === null) (req as any).body = Buffer.alloc(0);
   });
   return e.hooks!(scope);
  }, {prefix: HOOK_PREFIX + e.name});
 }
}
export function mountCliRoutes(app: FastifyInstance, ctx: CliContext) { for (const e of extensions) if (e.cliRoutes) mountIsolated(app, `extension ${e.name}`, s => e.cliRoutes!(s, ctx)); }
// Each activation owns its timers, including extensions activated after boot.
const active = new WeakMap<LoadedExtension, {controller: AbortController; ready: boolean}>();

/** HTTP may already be listening while the host starts plugins. Stateless ones need no warm-up. */
export function extensionReady(e: LoadedExtension) {
 return active.get(e)?.ready ?? !e.start;
}

function startSchedule(ctx: ExtensionContext, sch: PluginSchedule) {
 let running = false;
 const run = async () => {
  if (running || ctx.signal.aborted) return;
  running = true;
  try { await sch.run(ctx); }
  catch { if (!ctx.signal.aborted) console.error(`[extension ${ctx.name}] schedule ${sch.id}`, '执行失败'); }
  finally { running = false; }
 };
 let lastDay = '';
 const daily = () => {
  const stamp = localTime(new Date(), 13);
  const day = stamp.slice(0, 10);
  if (Number(stamp.slice(11, 13)) !== sch.hour || day === lastDay) return;
  lastDay = day;
  void run();
 };
 const timer = sch.intervalMs ? setInterval(run, Math.max(1000, Math.floor(sch.intervalMs))) : setInterval(daily, MINUTE_MS);
 timer.unref();
 ctx.signal.addEventListener('abort', () => clearInterval(timer), {once: true});
}

export async function startExtension(e: LoadedExtension) {
 const previous = active.get(e);
 if (previous && !previous.controller.signal.aborted) return;
 const controller = new AbortController();
 const state = {controller, ready: !e.start};
 active.set(e, state);
 const ctx = Object.freeze({name: e.name, dir: e.dir, manifest: Object.freeze({...e.manifest}), signal: controller.signal});
 try {
  await e.start?.(ctx);
  if (ctx.signal.aborted) return;
  for (const sch of e.schedules || []) startSchedule(ctx, sch);
  state.ready = true;
 } catch (err) {
  try { await stopExtension(e); } catch { console.error(`[extension ${e.name}] stop`, '启动失败后清理出错'); }
  throw err;
 }
}

export async function stopExtension(e: LoadedExtension) {
 const state = active.get(e);
 if (!state || state.controller.signal.aborted) return;
 state.ready = false;
 state.controller.abort();
 await e.stop?.();
}

export async function startExtensions() {
 // Up for a minute with them running: the crash counter of the self-installed ones starts over.
 setTimeout(() => {
  const list = installedExtensions();
  if (!Object.values(list).some(x => x.boots)) return;
  for (const x of Object.values(list)) x.boots = 0;
  saveInstalled(list);
 }, BOOT_OK_MS).unref();
 // A failed plugin is removed synchronously from extensions by the isolation handler.
 for (const e of [...extensions]) {
  try { await startExtension(e); }
  catch { failPlugin(`extension ${e.name}`, '扩展启动失败'); }
 }
}
/** Clears all managed plugin schedules and calls each extension's stop hook. */
export async function stopExtensions() {
 for (const e of [...extensions].reverse()) {
  try { await stopExtension(e); } catch (err: any) { console.error(`[extension ${e.name}] stop`, String(err?.message || err).slice(0, 400)); }
 }
}

/** Why an extension can't be loaded or unloaded in a running service (routes can't be added or removed), or ''. */
export function needsRestart(e: LoadedExtension, unloading: boolean) {
 if (e.workerPlacement) return t('Changing worker placement requires a restart.','更换执行节点调度器需要重启服务。');
 const routes = (['routes', 'brokerRoutes', 'cliRoutes', 'hooks'] as const).filter(k => e[k]);
 if (e.authProviders?.length) return '它有 authProviders，登录路由要重启才能增减';
 if (routes.length) return `它有 ${routes.join('、')}，HTTP 路由要重启才能增减`;
 if (unloading && e.start && !e.stop) return '它有 start 没有 stop，运行中的后台工作停不下来';
 return '';
}

/** Swaps an extension in a running service. `next` null: only unload. Returns why a restart is needed, or '' when done.
 *  When the new one fails to start, the old one is put back and started again. */
export async function swapExtension(name: string, next: LoadedExtension | null): Promise<string> {
 const old = extensions.find(e => e.name === name) || null;
 const why = (old && needsRestart(old, true)) || (next && needsRestart(next, false)) || '';
 if (next) checkNames(next, old || undefined);
 if (why) return why;
 if (old) { await stopExtension(old); unregister(old); }
 if (!next) return '';
 try {
  register(next);
  await startExtension(next);
 } catch (e: any) {
  unregister(next);
  if (old) { register(old); try { await startExtension(old); } catch (x: any) { console.error(`[extension ${name}] start`, String(x?.message || x).slice(0, 400)); } }
  throw Object.assign(new Error(`新版本没能启动${old ? '，已恢复旧版本' : ''}：${String(e?.message || e).slice(0, 300)}`), {statusCode: 500});
 }
 return '';
}

/** Public executable. Its update source is fixed when the deployment serves it. */
export function cliText(server = String(profile.publicUrl || '')) {
 return readFileSync(resolve('channels/cli/herald.mjs'), 'utf8')
  .replace("const RELEASE_SERVER = 'http://127.0.0.1:18760';", () => 'const RELEASE_SERVER = ' + JSON.stringify(server || 'http://127.0.0.1:18760') + ';')
  .replace("const RELEASE_ZONE = 'UTC+8';", () => 'const RELEASE_ZONE = ' + JSON.stringify(utcLabel()) + ';');
}

/** Source for one authenticated invocation. Unclassified extension clients default to owner-only. */
export function cliScripts(tier: string): string[] {
 if (tier !== 'owner' && tier !== 'friend') return [];
 const scripts: string[] = [];
 for (const e of extensions) {
  const files = [];
  if (tier === 'owner' || e.manifest.cliTier === 'friend') files.push('cli.mjs');
  if (tier === 'owner') files.push('cli.owner.mjs');
  for (const file of files) {
   const path = join(e.dir, file);
   if (existsSync(path)) scripts.push(readFileSync(path, 'utf8'));
  }
 }
 return scripts;
}
