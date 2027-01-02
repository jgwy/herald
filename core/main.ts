import {modules, requireModules} from './modules.ts';
import {clientRoutes} from './api/client.ts';
import {extensions} from './extensions.ts';
import {harnesses} from './harness.ts';
import {channelIds} from './channel.ts';
// Herald control service: the owner's dashboard API (127.0.0.1:18760) plus startup of the runtime and chat connectors.
import {loadChannels, mountChannelRoutes} from './channel.ts';
import {languageHooks,languageRoutes} from './api/languages.ts';
import {localizeValidationError} from './i18n/errors.ts';
import {t} from './i18n/context.ts';
import {tasksRoutes} from './api/tasks.ts';
import {documentsRoutes, saveDocument} from './api/documents.ts';
import {healthRoutes} from './api/health.ts';
import {chatRoutes} from './api/chat.ts';
import {observe, pruneAccessLogs, requestId} from './observe.ts';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import {readFileSync, readdirSync, existsSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {z} from 'zod';
import {db, root, INSTANCE_TAG, credential, saveCredential, seal, setSetting, event} from './store.ts';
import {authRoutes, authenticated} from './api/auth.ts';
import {startRuntime, stopBroker} from './broker/runtime.ts';
import {manageIdleEgress} from './container/egress.ts';
import {beginShutdown, holdStartup, kick, maintenance, recoverTasks, running, settleLaunches} from './tasks/scheduler.ts';
import {retireInactiveCliWork} from './tasks/cli-account.ts';
import {startConnectors} from './conversation/connectors.ts';
import {flushInbound} from './conversation/inbound.ts';
import {runHostActions} from './host-actions.ts';
import {loadHarnesses, mountHarnessRoutes} from './harness.ts';
import {artifactRoutes} from './api/artifacts.ts';
import {kbSyncAsync} from './knowledge/kb.ts';
import {startGitForwarder} from './tools/gitremote.ts';
import {profile, HERALD_PORT} from './profile.mjs';
import {mountAuthProviders} from './extension-auth.ts';
import {loadExtensions, mountRoutes, mountHooks, startExtensions, stopExtensions, HOOK_PREFIX} from './extensions.ts';
import {selectPlacementProvider,closePlacementProvider} from './tasks/placement-provider.ts';
import {initDistribution} from '#herald/bootstrap';

// Install the selected distribution's services before accepting requests or recovering jobs.
holdStartup(true);
initDistribution();

// ---------------------------------------------------------------------------------------------
// HTTP server, security checks, errors
// ---------------------------------------------------------------------------------------------

// The service listens on 127.0.0.1 behind the reverse proxy (deploy/Caddyfile): trust its X-Forwarded-For so the
// client address (rate limits, the request log) is the real one, not the proxy's.
const app = Fastify({logger: false, bodyLimit: 2 * 1024 * 1024, trustProxy: '127.0.0.1', genReqId: requestId});
observe(app, 'web');
languageHooks(app);
setInterval(() => void pruneAccessLogs(), 12 * 3600e3).unref();
void pruneAccessLogs();
await app.register(cookie);
/** The path every access rule below looks at: the route the router matched (its pattern, e.g. /api/tasks/:id), else the
 *  fully decoded request path. Never the raw URL: the router decodes %xx, so "/%61pi/state" reached /api/state while a
 *  check on the raw text would see no "/api/" and skip the login. */
function routePath(req: any): string {
 const routed = req.routeOptions?.url;
 if (routed && routed !== '/*' && routed !== '*') return routed;
 let p = String(req.url).split('?')[0];
 for (let i = 0; i < 3; i++) { let d = p; try { d = decodeURIComponent(p); } catch {} if (d === p) break; p = d; }
 return p.replace(/\/{2,}/g, '/');
}
// Webhooks (/api/hooks/*) have their own per-extension budget (extensions.ts mountHooks) instead of the per-IP one.
const isHook = (req: any) => routePath(req).startsWith(HOOK_PREFIX);
await app.register(rateLimit, {global: true, max: 300, timeWindow: '1 minute', allowList: isHook});

const allowedHosts = [`127.0.0.1:${HERALD_PORT}`, `localhost:${HERALD_PORT}`, ...(process.env.HERALD_HOSTS || process.env.HERALD_HOSTS || '').split(',').filter(Boolean)];

app.addHook('onRequest', async (req, reply) => {
 reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY')
  .header('Referrer-Policy', 'no-referrer').header('Cache-Control', 'no-store');
 const host = req.headers.host || '';
 if (!allowedHosts.includes(host)) return reply.code(403).send({code:'INVALID_HOST',error:t('Invalid host.','无效的访问地址')});
 // Writes must come from our own page (CSRF); a missing or unparsable Origin is refused.
 // The CLI API authenticates every call with a bearer key and never uses cookies, so it needs no Origin check; an
 // extension's webhooks (/api/hooks/<name>/…) verify their callers' signatures themselves and never use cookies either.
 const path = routePath(req);
 if(!ready&&path!=='/ready'&&path!=='/health')return reply.header('Retry-After','2').code(503).send({code:'STARTING'});
 const selfAuth = path.startsWith('/api/cli/') || isHook(req);
 if (!selfAuth && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
  let originHost = '';
  try { originHost = new URL(req.headers.origin || '').host; } catch {}
  if (originHost !== host) return reply.code(403).send({code:'ORIGIN_MISMATCH',error:t('Request origin mismatch. Reload the page.','请求来源不匹配，请刷新页面')});
 }
 if (path.startsWith('/api/') && !selfAuth && !path.startsWith('/api/auth/') && !authenticated(req)) {
  return reply.code(401).send({code:'AUTH_REQUIRED',error:t('Sign in first.','请先登录')});
 }
});

app.setErrorHandler((error: any, req, reply) => {
 if (error instanceof z.ZodError) {
  return reply.code(400).send(localizeValidationError(error.issues));
 }
 // Upstream failures (502/503/504: an external platform, a model service) carry a message meant for the caller; only
 // our own unexpected errors are hidden behind a generic answer and recorded as events.
 const code = error.statusCode && error.statusCode < 500 ? error.statusCode : [502, 503, 504].includes(error.statusCode) ? error.statusCode : 500;
 reply.code(code).send(code === 500
  ? {error:t('Request failed. Check the event log (request {id}).','操作未完成，请查看运行事件（请求 {id}）',{id:req.id}),code:'INTERNAL_ERROR',params:{id:req.id}}
  : {error:error.message});
 if (code === 500) event('error', `[请求 ${req.id}] ${String(error.message).slice(0, 580)}`);
});

// Extensions (extensions/<name>/, docs/en/extensions.md) load before any route, so their routes, tools and connectors exist from the first request.
// Channels first (their ids are connection kinds that extensions and harnesses may not reuse), then the rest.
await loadChannels();
await loadExtensions();
selectPlacementProvider(profile.scheduler,extensions);
process.once('exit',closePlacementProvider);
await loadHarnesses();
requireModules('channels',channelIds());
requireModules('harnesses',harnesses.keys());
requireModules('extensions',extensions.map(e=>e.name));
await authRoutes(app);
languageRoutes(app);
mountAuthProviders(app);
let ready=false;
healthRoutes(app,()=>ready);
clientRoutes(app);
if (modules.cli) (await import('../channels/cli/server.ts')).cliRoutes(app);
else (await import('../channels/cli/login.ts')).loginRoutes(app,false);
if (modules.dashboard) await (await import('./api/dashboard.ts')).dashboardRoutes(app);
artifactRoutes(app);

// Dashboard API, one module per domain (core/api/).
chatRoutes(app);
// Channels' own dashboard routes (declared by channels/<id>/channel.ts).
mountChannelRoutes(app);
tasksRoutes(app);
documentsRoutes(app);
// ---------------------------------------------------------------------------------------------
// Static dashboard and startup
// ---------------------------------------------------------------------------------------------

// Extensions' dashboard routes after the core's own, so a clash names the extension route.
mountRoutes(app);
mountHooks(app);
mountHarnessRoutes(app);
if (modules.dashboard) {
 await app.register((await import('@fastify/static')).default, {root: resolve('dist'), prefix: '/'});
 app.setNotFoundHandler((req, reply) =>
 req.url.startsWith('/api/') ? reply.code(404).send({code:'NOT_FOUND',error:t('Not found','接口不存在')}) : reply.sendFile('index.html'));
} else {
 app.setNotFoundHandler((_req, reply) => reply.code(404).send({code:'NOT_FOUND',error:t('Not found','接口不存在')}));
}

// Credential scratch dirs belong to this process (extensions sweep their own); any left from a previous run (crash or restart mid-call) are removed.
const shmPrefix = INSTANCE_TAG ? `herald-${INSTANCE_TAG}-` : 'herald-';
const shmRe = new RegExp(`^${shmPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(lark|gitlab)-[A-Za-z0-9]{6}$`);
for (const d of existsSync('/dev/shm') ? readdirSync('/dev/shm') : []) {
 if (shmRe.test(d)) rmSync(join('/dev/shm', d), {recursive: true, force: true});
}
const staging = join(root, 'control', 'staging');
if (existsSync(staging)) {
 for (const d of readdirSync(staging).filter(x => x.startsWith('cli-'))) rmSync(join(staging, d), {recursive: true, force: true});
}

const dashboardURL = await app.listen({host: '127.0.0.1', port: HERALD_PORT});
if (HERALD_PORT === 0) {
 const {host, port} = new URL(dashboardURL);
 allowedHosts.push(host, 'localhost:' + port);

}

// A connection change staged for the next start (control/pending-credentials.json, mode 600): merged into the saved
// credential before any task runs, the old value kept as setting credentialBackup:<space>:<kind>, the file removed.
// Used to switch a provider without disturbing a task that is running on it now.
{
 const file = join(root, 'control', 'pending-credentials.json');
 if (existsSync(file)) {
  try {
   const list = JSON.parse(readFileSync(file, 'utf8'));
   for (const p of Array.isArray(list) ? list : [list]) {
    if (!p?.space || !p?.kind || typeof p.merge !== 'object') continue;
    const old = credential(p.space, p.kind) || {};
    setSetting(`credentialBackup:${p.space}:${p.kind}`, {value: seal(old), at: new Date().toISOString()});
    saveCredential(p.space, p.kind, {...old, ...p.merge});
    event('config', `${p.kind} 连接已按待切换配置更新${p.merge.endpoint ? `：${String(p.merge.endpoint).replace(/^https?:\/\//, '').split('/')[0]}` : ''}（旧配置已备份）`, p.space);
   }
  } catch (e: any) { event('error', '待切换的连接配置没能应用：' + String(e?.message).slice(0, 200)); }
  try { rmSync(file, {force: true}); } catch {}
 }
}

// A library that refuses to sync (missing scope, Git trouble) must not keep the whole service from starting.
try { await kbSyncAsync(); } catch (e: any) { console.error('[kbSync]', e?.message); event('error', '知识库同步失败：' + String(e?.message).slice(0, 200)); }
const kbSyncTimer = setInterval(() => {
 if (maintenance) return; // The next pass can re-index after the ongoing file backup.
 void kbSyncAsync().catch((e: any) => { event('error', '知识库同步失败：' + String(e?.message).slice(0, 200)); });
}, 600000);
kbSyncTimer.unref();
await startGitForwarder().catch((e: any) => { console.error('[git-forwarder]', e?.message || e); });
await startRuntime(saveDocument);
const stopIdleEgress=manageIdleEgress(()=>running.size>0);
await recoverTasks();
await retireInactiveCliWork();
await startConnectors();
try {
 await startExtensions();
 requireModules('extensions',extensions.map(e=>e.name));
} catch (error) {
 stopIdleEgress();
 clearInterval(kbSyncTimer);
 await Promise.allSettled([stopExtensions(),app.close(),stopBroker()]);
 throw error;
}
try { await runHostActions('ready'); } catch { event('error', t('A host startup action failed.','宿主启动操作失败。')); }
ready=true;
holdStartup(false);
kick();
if(HERALD_PORT===0)process.send?.({dashboardURL});
event('system', `${profile.agent.name} 控制服务已启动`);

process.on('unhandledRejection', (reason: any) => {
 const msg = String(reason?.stack || reason?.message || reason).slice(0, 600);
 console.error('[unhandledRejection]', msg);
 try { event('error', '[unhandledRejection] ' + msg); } catch {}
});
process.on('uncaughtException', (err: any) => {
 const msg = String(err?.stack || err?.message || err).slice(0, 600);
 console.error('[uncaughtException]', msg);
 try { event('error', '[uncaughtException] ' + msg); } catch {}
});

let shuttingDown = false;
async function gracefulShutdown(signal: string) {
 if (shuttingDown) return;
 shuttingDown = true;
 beginShutdown();
 stopIdleEgress();
 clearInterval(kbSyncTimer);
 console.error(`[shutdown] received ${signal}, draining in-flight requests (up to 5s)...`);
 const hardTimer = setTimeout(() => {
  try { app.server.closeAllConnections(); } catch {}
  try { db.close(); } catch {}
  process.exit(0);
 }, 5000);
 hardTimer.unref();
 try {
  await Promise.allSettled([settleLaunches(), flushInbound(), stopExtensions(), app.close(), stopBroker()]);
 } finally {
  clearTimeout(hardTimer);
  try { db.close(); } catch {}
  process.exit(0);
 }
}
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
