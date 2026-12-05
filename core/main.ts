// Herald control service: the owner's dashboard API (127.0.0.1:18760) plus startup of the runtime and chat connectors.
import {harnessRoutes} from './api/harnesses.ts';
import {loadChannels, mountChannelRoutes} from './channel.ts';
import {stateRoutes} from './api/state.ts';
import {connectionsRoutes} from './api/connections.ts';
import {collabRoutes} from './api/collab.ts';
import {tasksRoutes} from './api/tasks.ts';
import {secretRoutes} from './broker/secrets.ts';
import {documentsRoutes, saveDocument} from './api/documents.ts';
import {healthRoutes} from './api/health.ts';
import {observe, pruneAccessLogs, requestId} from './observe.ts';
import {backupRoutes} from './api/backup.ts';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import {readFileSync, readdirSync, existsSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {z} from 'zod';
import {root, credential, saveCredential, seal, setSetting, event} from './store.ts';
import {authRoutes, authenticated} from './api/auth.ts';
import {startRuntime, stopBroker} from './broker/runtime.ts';
import {maintenance, recoverTasks} from './tasks/scheduler.ts';
import {retireInactiveCliWork} from './tasks/cli-account.ts';
import {startConnectors} from './conversation/connectors.ts';
import {loadHarnesses, mountHarnessRoutes} from './harness.ts';
import {artifactRoutes} from './api/artifacts.ts';
import {kbSync} from './knowledge/kb.ts';
import {startGitForwarder} from './tools/gitremote.ts';
import {cliRoutes} from '../channels/cli/server.ts';
import {profile} from './profile.mjs';
import {loadExtensions, mountRoutes, mountHooks, startExtensions, HOOK_PREFIX} from './extensions.ts';


// ---------------------------------------------------------------------------------------------
// HTTP server, security checks, errors
// ---------------------------------------------------------------------------------------------

// The service listens on 127.0.0.1 behind the reverse proxy (deploy/Caddyfile): trust its X-Forwarded-For so the
// client address (rate limits, the request log) is the real one, not the proxy's.
const app = Fastify({logger: false, bodyLimit: 2 * 1024 * 1024, trustProxy: '127.0.0.1', forceCloseConnections: true, genReqId: requestId});
observe(app, 'web');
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

const allowedHosts = ['127.0.0.1:18760', 'localhost:18760', ...(process.env.HERALD_HOSTS || '').split(',').filter(Boolean)];

app.addHook('onRequest', async (req, reply) => {
 reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY')
  .header('Referrer-Policy', 'no-referrer').header('Cache-Control', 'no-store');
 const host = req.headers.host || '';
 if (!allowedHosts.includes(host)) return reply.code(403).send({error: '无效的访问地址'});
 // Writes must come from our own page (CSRF); a missing or unparsable Origin is refused.
 // The CLI API authenticates every call with a bearer key and never uses cookies, so it needs no Origin check; an
 // extension's webhooks (/api/hooks/<name>/…) verify their callers' signatures themselves and never use cookies either.
 const path = routePath(req);
 const selfAuth = path.startsWith('/api/cli/') || isHook(req);
 if (!selfAuth && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
  let originHost = '';
  try { originHost = new URL(req.headers.origin || '').host; } catch {}
  if (originHost !== host) return reply.code(403).send({error: '请求来源不匹配，请刷新页面'});
 }
 if (path.startsWith('/api/') && !selfAuth && !path.startsWith('/api/auth/') && !authenticated(req)) {
  return reply.code(401).send({error: '请先登录'});
 }
});

app.setErrorHandler((error: any, req, reply) => {
 if (error instanceof z.ZodError) {
  return reply.code(400).send({error: error.issues.map((x: any) => `${x.path.join('.')}: ${x.message}`).join('；')});
 }
 // Upstream failures (502/503/504: an external platform, a model service) carry a message meant for the caller; only
 // our own unexpected errors are hidden behind a generic answer and recorded as events.
 const code = error.statusCode && error.statusCode < 500 ? error.statusCode : [502, 503, 504].includes(error.statusCode) ? error.statusCode : 500;
 reply.code(code).send({error: code === 500 ? `操作未完成，请查看运行事件（请求 ${req.id}）` : error.message});
 if (code === 500) event('error', `[请求 ${req.id}] ${String(error.message).slice(0, 580)}`);
});

// Extensions (extensions/<name>/, docs/en/extensions.md) load before any route, so their routes, tools and connectors exist from the first request.
// Channels first (their ids are connection kinds that extensions and harnesses may not reuse), then the rest.
await loadChannels();
await loadExtensions();
await loadHarnesses();
await authRoutes(app);
healthRoutes(app);
// The dashboard's own errors (web/main.tsx), behind the login like every /api/ route; a few per minute at most.
app.post('/api/client-log', {config: {rateLimit: {max: 10, timeWindow: '1 minute'}}}, async (req: any) => {
 const b = req.body || {};
 event('client', `看板页面出错（${String(b.page || '').slice(0, 80)}）：${String(b.message || '').slice(0, 300)}${b.stack ? '\n' + String(b.stack).slice(0, 600) : ''}`);
 return {ok: true};
});
cliRoutes(app);
artifactRoutes(app);

// Dashboard API, one module per domain (core/api/).
stateRoutes(app);
connectionsRoutes(app);
// Channels' own dashboard routes (declared by channels/<id>/channel.ts).
mountChannelRoutes(app);
collabRoutes(app);
tasksRoutes(app);
harnessRoutes(app);
secretRoutes(app);
documentsRoutes(app);
backupRoutes(app);
// ---------------------------------------------------------------------------------------------
// Static dashboard and startup
// ---------------------------------------------------------------------------------------------

// Extensions' dashboard routes after the core's own, so a clash names the extension route.
mountRoutes(app);
mountHooks(app);
mountHarnessRoutes(app);
await app.register(staticFiles, {root: resolve('dist'), prefix: '/'});
app.setNotFoundHandler((req, reply) =>
 req.url.startsWith('/api/') ? reply.code(404).send({error: '接口不存在'}) : reply.sendFile('index.html'));

// Credential scratch dirs belong to this process (extensions sweep their own); any left from a previous run (crash or restart mid-call) are removed.
for (const d of existsSync('/dev/shm') ? readdirSync('/dev/shm') : []) {
 if (/^herald-(lark|gitlab)-/.test(d)) rmSync(join('/dev/shm', d), {recursive: true, force: true});
}
const staging = join(root, 'control', 'staging');
if (existsSync(staging)) {
 for (const d of readdirSync(staging).filter(x => x.startsWith('cli-'))) rmSync(join(staging, d), {recursive: true, force: true});
}

await app.listen({host: '127.0.0.1', port: 18760});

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
try { kbSync(); } catch (e: any) { console.error('[kbSync]', e?.message); event('error', '知识库同步失败：' + String(e?.message).slice(0, 200)); }
setInterval(() => {
 if (maintenance) return; // The next pass can re-index after the ongoing file backup.
 try { kbSync(); } catch (e: any) { event('error', '知识库同步失败：' + String(e?.message).slice(0, 200)); }
}, 600000).unref();
startGitForwarder();
await startRuntime(saveDocument);
await recoverTasks();
await retireInactiveCliWork();
await startConnectors();
await startExtensions();
// After a reboot an intranet VPN can come up disconnected; when an intranet proxy and a GitLab host are configured, reach the
// host through the proxy once a few minutes after start and tell the owner if it fails.
const intranetProxy = profile.network.intranetProxy, intranetProbe = String(profile.gitlab.host || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
if (intranetProxy && intranetProbe) setTimeout(() => execFile('curl', ['-sS', '-o', '/dev/null', '-m', '20', '-w', '%{http_code}', '-x', intranetProxy, `https://${intranetProbe}/`], (e, out) => {
 if (!e && /^[23]\d\d$/.test(String(out).trim())) return;
 const vpn = profile.network.vpnName, box = profile.network.vpnContainer;
 event('error', `${vpn ? `${vpn}（公司内网）` : '公司内网'}不通：${String(e?.message || out).slice(0, 120)}；请检查${box ? ` ${box} 的 VPN ` : '内网 VPN / 代理'}是否已连接`);
}), 180000).unref();
event('system', `${profile.agent.name} 控制服务已启动`);

process.on('SIGTERM', async () => {
 // Running tasks outlive this process (KillMode=process); their in-flight broker calls get up to 25 s to finish.
 setTimeout(() => process.exit(0), 25000).unref();
 app.server.closeAllConnections();
 await Promise.allSettled([app.close(), stopBroker()]);
 process.exit(0);
});
