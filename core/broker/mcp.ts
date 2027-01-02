import {t as tr} from '../i18n/server.ts';
// Chat/agent desk interface for managing external MCP servers (owner_config action=mcp).
import {getSetting} from '../store.ts';
import {taskAuthority} from '../access/authority.ts';
import {profile} from '../profile.mjs';
import {
 importMcpJson, listMcpServers, probeMcpServer, removeMcpServer, saveMcpServer, toggleMcpServer,
} from '../container/mcp.ts';

const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), {statusCode});

export async function mcpAction(w: any, b: any) {
 if (taskAuthority(w?.task) !== 'owner') {
  throw fail(tr("Only the owner can manage MCP servers directly.", "MCP 服务仅限本人直接管理"), 403);
 }
 const op = String(b?.op || 'list').trim().toLowerCase();
 const dashUrl = String(getSetting('publicUrl', profile.publicUrl) || '').replace(/\/+$/, '') + '/#/settings/mcp';
 if (op === 'list') {
  return {...listMcpServers(), manageAt: dashUrl};
 }
 if (op === 'add' || op === 'save') {
  const server = saveMcpServer({...b, args: b.mcpArgs ?? b.args}, tr("Chat", "对话"), op === 'add' ? 'create' : 'upsert');
  return {ok: true, server, manageAt: dashUrl};
 }
 if (op === 'import') {
  const res = importMcpJson(b.json ?? b.config ?? {mcpServers: b.mcpServers}, {audience: b.audience, sources: b.sources, spaces: b.spaces, how: tr("Chat import", "对话导入"), overwrite: b.overwrite === true});
  return {ok: true, ...res, manageAt: dashUrl};
 }
 if (op === 'toggle') {
  const enabled = b.enabled ?? b.on;
  if (typeof enabled !== 'boolean') throw fail(tr("Specify enabled or on.", "需要指定 enabled 或 on"));
  const server = toggleMcpServer(b.name, enabled, tr("Chat", "对话"));
  return {ok: true, server};
 }
 if (op === 'remove' || op === 'delete') {
  return {ok: true, ...removeMcpServer(b.name, tr("Chat", "对话"))};
 }
 if (op === 'test' || op === 'probe') {
  return await probeMcpServer(b.url || b.command ? b : b.name || b);
 }
 throw fail(tr("Use list, save, import, toggle, remove or test.", "mcp op 只能是 list / save / import / toggle / remove / test"));
}
