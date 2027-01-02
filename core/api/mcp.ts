// Dashboard API for managing external MCP servers (list, create/update, toggle, delete, JSON import, live probe).
import type {FastifyInstance} from 'fastify';
import {requireRole, writableSpaces} from '../auth/guard.ts';
import {localizeError, systemMessage} from '../i18n/errors.ts';
import {
 importMcpJson, listMcpServers, probeMcpServer, removeMcpServer, saveMcpServer, toggleMcpServer,
} from '../container/mcp.ts';

// The registry owns private credentials and configures workers in every space.
function requireMcpOwner(req: unknown) {
 const actor = requireRole(req, ['owner']);
 if (!actor.isOwner || writableSpaces(actor).length !== actor.spaces.length) {
  throw Object.assign(new Error('MCP 服务仅限具有完整空间权限的本人管理'), {statusCode: 403});
 }
}

async function probe(target: Parameters<typeof probeMcpServer>[0]) {
 const result = await probeMcpServer(target);
 if ('error' in result && result.error) return {...result, ...localizeError(result.error, 502)};
 if ('note' in result && result.note) return {...result, note: systemMessage(result.note)};
 return result;
}

export function mcpRoutes(app: FastifyInstance) {
 app.get('/api/mcp', async (req) => {
  requireMcpOwner(req);
  return listMcpServers();
 });

 app.post('/api/mcp', async (req: any) => {
  requireMcpOwner(req);
  const server = saveMcpServer(req.body || {}, '看板', 'create');
  return {ok: true, server, ...listMcpServers()};
 });

 app.put('/api/mcp/:name', async (req: any) => {
  requireMcpOwner(req);
  const server = saveMcpServer({...(req.body || {}), name: req.params.name}, '看板', 'update');
  return {ok: true, server, ...listMcpServers()};
 });

 app.patch('/api/mcp/:name/toggle', async (req: any) => {
  requireMcpOwner(req);
  if (typeof req.body?.enabled !== 'boolean') throw Object.assign(new Error('需要指定启用状态'), {statusCode: 400});
  const server = toggleMcpServer(req.params.name, req.body.enabled, '看板');
  return {ok: true, server, ...listMcpServers()};
 });

 app.delete('/api/mcp/:name', async (req: any) => {
  requireMcpOwner(req);
  const removed = removeMcpServer(req.params.name, '看板');
  return {ok: true, ...removed, ...listMcpServers()};
 });

 app.post('/api/mcp/import', async (req: any) => {
  requireMcpOwner(req);
  const b = req.body || {};
  const result = importMcpJson(b.json ?? b, {audience: b.audience, sources: b.json !== undefined ? b.sources : undefined, spaces: b.spaces, how: '看板导入', overwrite: b.json !== undefined && b.overwrite === true});
  const skipped = result.skipped.map(({name, reason}) => {
   const {error, ...details} = localizeError(reason, 400);
   return {name, reason: error, ...details};
  });
  return {ok: true, ...result, skipped, ...listMcpServers()};
 });

 app.post('/api/mcp/test', async (req: any) => {
  requireMcpOwner(req);
  return probe(req.body || {});
 });

 app.post('/api/mcp/:name/test', async (req: any) => {
  requireMcpOwner(req);
  return probe(String(req.params.name));
 });
}
