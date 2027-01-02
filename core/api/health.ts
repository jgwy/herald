// Health: GET /health for monitors and load balancers (no login: answers with counts only, never names or reasons),
// GET /api/health for the owner (behind the dashboard login: what failed and why).
// 200 when the database answers and the broker listens; 503 otherwise. `degraded` lists what works only in part.
import {modules} from '../modules.ts';
import {existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import type {FastifyInstance} from 'fastify';
import {db, getSetting, root} from '../store.ts';
import {HERALD_VERSION, FORMAT_VERSIONS} from '../version.ts';
import {allChannels} from '../channel.ts';
import {extensions} from '../extensions.ts';
import {allHarnesses} from '../harness.ts';
import {requireRole} from '../auth/guard.ts';
import {systemMessage} from '../i18n/errors.ts';
import {failedPlugins} from '../isolate.ts';
import {getPlacementProvider,placementHealth} from '../tasks/placement-provider.ts';
import {isDraining} from '../tasks/lifecycle.ts';
import {dispatchPaused,dispatchPoolStatus} from '../tasks/dispatch.ts';
import {brokerListening} from '../broker/runtime.ts';

const started = Date.now();

function report() {
 let database = true;
 try { db.prepare('SELECT 1').get(); } catch { database = false; }
 const broker = brokerListening();
 const harnesses = allHarnesses().map(h => {
  try {
   const status = h.ready();
   return {id: h.id, ready: status.ok, reason: status.reason ? systemMessage(status.reason) : null};
  } catch { return {id: h.id, ready: false, reason: systemMessage('状态检查失败')}; }
 });
 const live = (() => { try { return getSetting('connections', {}) || {}; } catch { return {}; } })();
 const down = Object.entries(live).filter(([, v]: [string, any]) => v?.down).map(([k, v]: [string, any]) => ({connection: k, message: systemMessage(String(v.message || ''))}));
 const startPool=dispatchPoolStatus();
 const degraded = [
  ...(startPool==='unavailable'?['start-pool']:[]),
  ...(dispatchPaused()?['memory-pressure']:[]),
  ...(failedPlugins.size ? ['plugins'] : []),
  ...(down.length ? ['connections'] : []),
  ...(harnesses.length && !harnesses.some(h => h.ready) ? ['harnesses'] : []),
  ...(!existsSync(join(root, 'control', 'worker-ready')) ? ['worker-image'] : []),
  ...(modules.dashboard && !existsSync(resolve('dist', 'index.html')) ? ['dashboard'] : []),
 ];
  const placementProvider = getPlacementProvider();
  return {
   ok: database && broker,
   version: HERALD_VERSION,
   formats: FORMAT_VERSIONS,
   uptimeSeconds: Math.floor((Date.now() - started) / 1000),
   checks: {database: database ? 'ok' : 'error', broker: broker ? 'ok' : 'down'},
   components: {channels: allChannels().length, extensions: extensions.length, harnesses: harnesses.length, harnessesReady: harnesses.filter(h => h.ready).length,
    failedPlugins: failedPlugins.size, connectionsDown: down.length},
   degraded,
   detail: {startPool, ...(placementProvider?{remoteNodes:placementHealth()}:{}), dashboard:modules.dashboard, cli:modules.cli, failedPlugins: Object.fromEntries(failedPlugins), connectionsDown: down, harnessesNotReady: harnesses.filter(h => !h.ready).map(h => ({id: h.id, reason: h.reason}))},
  };
}

export function healthRoutes(app: FastifyInstance, started:()=>boolean = ()=>true) {
 app.get('/ready', async (_req, reply) => {
  const draining=isDraining();
  const r=started()&&!draining?report():null;
  const ready=!!r?.ok&&!r.degraded.length;
  return reply.header('Cache-Control','no-store').code(ready?200:503).send({ready,draining});
 });
 app.get('/health', async (_req, reply) => {
  const {detail: _detail, ...r} = report();
  return reply.code(r.ok ? 200 : 503).send(r);
 });
 app.get('/api/health', async (req, reply) => {
  requireRole(req, ['owner', 'admin']);
  const r = report();
  return reply.code(r.ok ? 200 : 503).send(r);
 });
}
