// The deployment's own MCP servers (config/mcp.json, and those extensions bring), offered to every harness next to Herald's own server.
//   {"servers": {"<name>": {"command": "npx", "args": ["-y", "<package>"], "env": {"K": "v"}, "audience": ["owner"]},
//                "<name>": {"url": "https://…/mcp", "headers": {"Authorization": "Bearer …"}, "audience": ["owner", "member"]}}}
// A command runs inside the task's container (its sandbox, behind the egress proxy); a url is reached directly.
// audience (default: the owner only) is who the task works for: owner, member (anyone else in a company scene), guest
// (CLI friends). Secrets in env/headers stay out of git: keep config/mcp.json local to the server.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {configDir} from '../profile.mjs';
import {taskAudience} from '../access/who.ts';
import {extensionMcpServers} from '../extensions.ts';

export type McpServer = {name: string, command?: string, args?: string[], env?: Record<string, string>, url?: string, headers?: Record<string, string>};
let cache: {at: number, servers: (McpServer & {audience: string[]})[]} | null = null;
function load() {
 if (cache && Date.now() - cache.at < 60000) return cache.servers;
 const file = join(configDir, 'mcp.json'); let raw: any = {};
 try { raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}; } catch (e: any) { console.error('[mcp.json]', String(e?.message || e).slice(0, 200)); }
 const servers = Object.entries(raw.servers || {}).flatMap(([name, s]: [string, any]) => {
  if (!/^[a-z0-9_-]{1,32}$/.test(name) || name === 'herald' || !s || (!s.command && !s.url)) { console.error('[mcp.json] skipped', name); return []; }
  const str = (o: any) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, String(v)]));
  return [{name, ...(s.command ? {command: String(s.command), args: (s.args || []).map(String), env: str(s.env)} : {url: String(s.url), headers: str(s.headers)}),
   audience: Array.isArray(s.audience) ? s.audience.map(String) : ['owner']}];
 });
 cache = {at: Date.now(), servers}; return servers;
}
/** The servers this task may use (for the runner input `mcpServers`): config/mcp.json's, then the extensions' (mcpServers hook). */
export function mcpServersFor(task: any): McpServer[] {
 const a = taskAudience(task);
 const own = load(), names = new Set(own.map(s => s.name));
 const ext = extensionMcpServers(task).flatMap(({ext: _ext, audience, ...s}) => {
  if (!/^[a-z0-9_-]{1,32}$/.test(s.name) || s.name === 'herald' || names.has(s.name) || (!s.command && !s.url)) return [];
  names.add(s.name);
  return [{...s, audience: audience?.length ? audience : ['owner']}];
 });
 return [...own, ...ext].filter(s => s.audience.includes(a)).map(({audience, ...s}) => s);
}
