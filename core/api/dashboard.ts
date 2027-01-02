import type {FastifyInstance} from 'fastify';
import {event} from '../store.ts';
import {avatarRoutes} from './avatar.ts';
import {usersRoutes} from './users.ts';
import {stateRoutes} from './state.ts';
import {connectionsRoutes} from './connections.ts';
import {collabRoutes} from './collab.ts';
import {harnessRoutes} from './harnesses.ts';
import {executionRoutes} from './execution.ts';
import {secretRoutes} from '../broker/secrets.ts';
import {mcpRoutes} from './mcp.ts';
import {backupRoutes} from './backup.ts';

export async function dashboardRoutes(app:FastifyInstance) {
 // The dashboard's own errors (web/main.tsx), behind the login like every /api/ route; a few per minute at most.
 app.post('/api/client-log', {config: {rateLimit: {max: 10, timeWindow: '1 minute'}}}, async (req: any) => {
  const b = req.body || {};
  event('client', `看板页面出错（${String(b.page || '').slice(0, 80)}）：${String(b.message || '').slice(0, 300)}${b.stack ? '\n' + String(b.stack).slice(0, 600) : ''}`);
  return {ok: true};
 });
 avatarRoutes(app);
 await usersRoutes(app);
 stateRoutes(app);
 connectionsRoutes(app);
 collabRoutes(app);
 harnessRoutes(app);
 executionRoutes(app);
 secretRoutes(app);
 mcpRoutes(app);
 backupRoutes(app);
}
