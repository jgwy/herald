// Health: GET /health for monitors and load balancers (no login: answers with counts only, never names or reasons),
// GET /api/health for the owner (behind the dashboard login: what failed and why).
// 200 when the database answers and the broker listens; 503 otherwise. `degraded` lists what works only in part.
import {existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import type {FastifyInstance} from 'fastify';
import {db, getSetting, root} from '../store.ts';
import {HERALD_VERSION} from '../version.ts';
import {allChannels} from '../channel.ts';
import {extensions} from '../extensions.ts';
import {harnessView} from '../harness.ts';
import {failedPlugins} from '../isolate.ts';
import {brokerListening} from '../broker/runtime.ts';

const started = Date.now();

function report() {
 let database = true;
 try { db.prepare('SELECT 1').get(); } catch { database = false; }
 const broker = brokerListening();
 const harnesses = (() => { try { return harnessView(); } catch { return []; } })();
 const live = (() => { try { return getSetting('connections', {}) || {}; } catch { return {}; } })();
 const down = Object.entries(live).filter(([, v]: [string, any]) => v?.down).map(([k, v]: [string, any]) => ({connection: k, message: String(v.message || '')}));
 const degraded = [
  ...(failedPlugins.size ? ['plugins'] : []),
  ...(down.length ? ['connections'] : []),
  ...(harnesses.length && !harnesses.some(h => h.ready) ? ['harnesses'] : []),
  ...(!existsSync(join(root, 'control', 'worker-ready')) ? ['worker-image'] : []),
  ...(!existsSync(resolve('dist', 'index.html')) ? ['dashboard'] : []),
 ];
 return {
  ok: database && broker,
  version: HERALD_VERSION,
  uptimeSeconds: Math.floor((Date.now() - started) / 1000),
  checks: {database: database ? 'ok' : 'error', broker: broker ? 'ok' : 'down'},
  components: {channels: allChannels().length, extensions: extensions.length, harnesses: harnesses.length, harnessesReady: harnesses.filter(h => h.ready).length,
   failedPlugins: failedPlugins.size, connectionsDown: down.length},
  degraded,
  detail: {failedPlugins: Object.fromEntries(failedPlugins), connectionsDown: down, harnessesNotReady: harnesses.filter(h => !h.ready).map(h => ({id: h.id, reason: h.reason}))},
 };
}

export function healthRoutes(app: FastifyInstance) {
 app.get('/health', async (_req, reply) => {
  const {detail: _detail, ...r} = report();
  return reply.code(r.ok ? 200 : 503).send(r);
 });
 app.get('/api/health', async (_req, reply) => {
  const r = report();
  return reply.code(r.ok ? 200 : 503).send(r);
 });
}
