// Host-side MCP probe. Use the same SDK as the runner instead of accepting an arbitrary 2xx response.
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {HERALD_VERSION} from '../version.ts';

const TIMEOUT_MS = 8000;
const MAX_TOOLS = 60;
const MAX_RESPONSE = 2 * 1024 * 1024;

export async function probeRemote(url: URL, transport: 'http' | 'sse', headers: Record<string, string>) {
 const started = performance.now();
 const deadline = AbortSignal.timeout(TIMEOUT_MS);
 const client = new Client({name: 'herald', version: HERALD_VERSION});
 let stage: 'connect' | 'initialize' | 'tools' = 'connect';
 let status: number | undefined;
 let bytes = 0;
 const request = async (target: URL | string, init: RequestInit = {}) => {
  const endpoint = new URL(target);
  if (endpoint.origin !== url.origin || endpoint.username || endpoint.password) throw new Error('Invalid MCP endpoint');
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  const res = await fetch(endpoint, {...init, redirect: 'error', signal});
  if (init.method === 'POST' || status === undefined) status = res.status;
  if (stage === 'connect' && res.ok) stage = 'initialize';
  if (!res.body) return res;
  const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
   transform(chunk, controller) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE) throw new Error('MCP response too large');
    controller.enqueue(chunk);
   },
  }));
  return new Response(body, {headers: res.headers, status: res.status});
 };
 const opts = {fetch: request, requestInit: {headers, redirect: 'error' as const}};
 const channel = transport === 'sse'
  ? new SSEClientTransport(url, opts)
  : new StreamableHTTPClientTransport(url, opts);
 const timing = () => ({transport, status, latencyMs: Math.round(performance.now() - started)});
 // Never put remote errors or echoed authorization fields in API responses, logs or model context.
 const masks = Object.values(headers).flatMap(value => [value, value.replace(/^\S+\s+/, '')]).filter(Boolean);
 const clean = (s: string, max: number) => {
  for (const v of masks) s = s.replaceAll(v, '[redacted]');
  return s.replace(/\s+/g, ' ').trim().slice(0, max);
 };
 const check = async () => {
  await client.connect(channel, {signal: deadline, timeout: TIMEOUT_MS});
  const info = client.getServerVersion()!;
  const serverInfo = {name: clean(info.name, 100), version: clean(info.version, 50)};
  if (!client.getServerCapabilities()?.tools) {
   return {ok: true, ...timing(), stage: 'initialized', serverInfo, tools: [], toolsCount: 0, note: '握手成功，服务未声明工具能力'};
  }
  stage = 'tools';
  const result = await client.listTools(undefined, {signal: deadline, timeout: TIMEOUT_MS});
  const tools = result.tools.slice(0, MAX_TOOLS).map(t => ({
   name: clean(t.name, 100), description: clean(t.description || '', 120),
  }));
  const note = result.nextCursor || result.tools.length > tools.length ? '仅显示首批工具' : undefined;
  return {ok: true, ...timing(), stage: 'ready', serverInfo, toolsCount: tools.length, tools, note};
 };
 try {
  // An SSE stream may be open without ever sending its endpoint. Bound the entire exchange.
  const timeout = new Promise<never>((_resolve, reject) => {
   deadline.addEventListener('abort', () => reject(deadline.reason), {once: true});
  });
  return await Promise.race([check(), timeout]);
 } catch {
  const label = {connect: '连接', initialize: '协议握手', tools: '工具发现'}[stage];
  const error = deadline.aborted ? label + '超时' : label + '失败，请检查服务地址、协议和认证信息';
  return {ok: false, ...timing(), stage, error};
 } finally {
  await client.close().catch(() => {});
 }
}
