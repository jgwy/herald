// Pi has a shell but no native MCP transport. A worker-local Unix socket lets it
// list and call the current task's servers. Only the runner holds their credentials.
import {createRequire} from 'node:module';
import {createConnection, createServer} from 'node:net';
import {pathToFileURL} from 'node:url';

const MAX_QUERY = 1024 * 1024;
const CONNECT_MS = 10000;
const CALL_MS = 600000;
const socketPath = '/tmp/herald-pi-mcp.sock';

function transportFor(server, require, controller) {
 if (server.command) {
  const {StdioClientTransport} = require('@modelcontextprotocol/sdk/client/stdio.js');
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
   if (/^(?:https?_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(key)) env[key] = value;
  }
  return new StdioClientTransport({command: server.command, args: server.args || [], stderr: 'ignore', env: {...env, ...server.env}});
 }
 const url = new URL(server.url);
 const options = {
  requestInit: {headers: server.headers || {}, redirect: 'error'},
  fetch: (address, init) => fetch(address, {
   ...init, redirect: 'error',
   signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
  }),
 };
 if (server.transport === 'sse') {
  const {SSEClientTransport} = require('@modelcontextprotocol/sdk/client/sse.js');
  return new SSEClientTransport(url, options);
 }
 const {StreamableHTTPClientTransport} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
 return new StreamableHTTPClientTransport(url, options);
}

// Only mask credentials of the server that returned this response. Ordinary configuration
// (DEBUG=1, locales, paths) is also present in the server environment and may be valid tool data.
function credentialMasks(server) {
 const named = new Set(server.secretKeys || []);
 const masks = new Set();
 for (const [key, value] of [...Object.entries(server.env || {}), ...Object.entries(server.headers || {})]) {
  if (!value || !(named.has(key) || /authorization|token|password|passwd|secret|api[-_]?key|cookie|credential|(?:^|[-_])key$/i.test(key))) continue;
  masks.add(String(value));
  const token = String(value).replace(/^(?:Bearer|Basic)\s+/i, '');
  if (token) masks.add(token);
 }
 return [...masks].sort((a, b) => b.length - a.length);
}

export async function startPiMcp(servers, path = socketPath, sdkRoot = '/opt/herald-mcp') {
 const require = createRequire(sdkRoot + '/core/mcp/server.mjs');
 const clients = new Map();
 const pending = new Map();
 const sockets = new Set();
 const byName = new Map(servers.map(s => [s.name, s]));
 const masks = new Map(servers.map(s => [s.name, credentialMasks(s)]));
 async function connect(server) {
  const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
  const client = new Client({name: 'herald-pi', version: '0.2.2'});
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECT_MS);
  clients.set(server.name, client);
  client.onclose = () => {
   controller.abort();
   if (clients.get(server.name) !== client) return;
   clients.delete(server.name);
   pending.delete(server.name);
  };
  try {
   await client.connect(transportFor(server, require, controller), {timeout: CONNECT_MS, signal: controller.signal});
   return client;
  } catch (error) {
   controller.abort();
   await client.close().catch(() => {});
   if (clients.get(server.name) === client) {
    clients.delete(server.name);
    pending.delete(server.name);
   }
   throw error;
  } finally {
   clearTimeout(timer);
  }
 }
 async function run({server, tool, args, cursor}) {
  const spec = byName.get(server);
  if (!spec) return {error: 'MCP server is not enabled for this task'};
  if (!pending.has(server)) pending.set(server, connect(spec));
  const client = await pending.get(server);
  if (!tool) return client.listTools(cursor ? {cursor} : {}, {timeout: CONNECT_MS});
  return client.callTool({name: tool, arguments: args || {}}, undefined, {timeout: CALL_MS});
 }

 const listener = createServer({allowHalfOpen: true}, socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => socket.destroy());
  socket.setTimeout(CONNECT_MS, () => socket.destroy());
  let raw = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
   raw += chunk;
   if (raw.length > MAX_QUERY) socket.destroy();
  });
  socket.on('end', async () => {
   if (socket.destroyed) return;
   socket.setTimeout(0);
   try {
    const query = JSON.parse(raw);
    const result = await run(query);
    const secrets = masks.get(query.server) || [];
    const text = JSON.stringify(result, (_k, val) => {
     if (typeof val !== 'string') return val;
     for (const secret of secrets) val = val.replaceAll(secret, '[redacted]');
     return val;
    });
    socket.end(text);
   } catch {
    socket.end('{"error":"MCP operation failed. Check server status, tool arguments and transport support."}');
   }
  });
 });
 await new Promise((resolve, reject) => {
  listener.once('error', reject);
  listener.listen(path, resolve);
 });
 return async () => {
  listener.close();
  for (const socket of sockets) socket.destroy();
  await Promise.allSettled([...clients.values()].map(c => c.close()));
 };
}

async function main() {
 const [server, tool] = process.argv.slice(2);
 if (!server) throw new Error('Expected a server name');
 let data = '';
 if (!process.stdin.isTTY) for await (const chunk of process.stdin) data += chunk;
 const input = JSON.parse(data || '{}');
 const socket = createConnection(process.env.HERALD_PI_MCP_SOCKET || socketPath);
 socket.end(JSON.stringify(tool ? {server, tool, args: input} : {server, cursor: input.cursor}));
 let response = '';
 socket.setEncoding('utf8');
 for await (const chunk of socket) response += chunk;
 const result = JSON.parse(response);
 console.log(response);
 if (result.error || result.isError) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 main().catch(() => {
  console.error('MCP request failed. Supply a server name, optional tool name and JSON input on stdin.');
  process.exitCode = 1;
 });
}
