// Antigravity (Google's `agy` CLI, headless: `agy -p --output-format stream-json`): runs inside the task container
// (run.mjs). It authenticates with a Gemini API key (modelProvider "gemini"; Antigravity's FAQ does not support wrapping
// the CLI on a consumer Google login), and the key never enters the container: agy talks to this harness's broker relay
// (GOOGLE_GEMINI_BASE_URL → /gemini/…), which adds the real key and records usage.
// The binary is a shared host tool: /srv/herald/tools/antigravity/bin/agy → /opt/tools/antigravity/bin/agy.
//
// Entry point: the default export (the harness definition the core loads); the relay (GET/POST /gemini/*) is in brokerRoutes.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {clearHarnessDown, credential, db, defineHarness, event, keyRefused, monthKey, now, root} from '../../core/sdk.ts';

const BIN = join(root, 'tools', 'antigravity', 'bin', 'agy');
const DEFAULT_ENDPOINT = 'https://generativelanguage.googleapis.com';
/** Upstream request limit (30 min). */
const UPSTREAM_TIMEOUT_MS = 1800000;

/** Usage row `id` settled at the configured prices from Gemini usageMetadata (or marked unknown). */
function settle(config: any, id: string, u: any) {
 if (u && Number.isFinite(u.promptTokenCount)) {
  const cached = u.cachedContentTokenCount || 0, output = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
  const cost = (Math.max(0, u.promptTokenCount - cached) * (config.inputPrice || 0) + cached * (config.cachePrice || 0) + output * (config.outputPrice || 0)) / 1e6;
  db.prepare("UPDATE usage SET reserved=0,cost=?,input_tokens=?,output_tokens=?,cached_tokens=?,status='settled' WHERE id=?")
   .run(cost, u.promptTokenCount, output, cached, id);
  clearHarnessDown('antigravity');
 } else db.prepare("UPDATE usage SET reserved=0,status='usage_unknown' WHERE id=?").run(id);
}

/** What the connection bills in (ISO code; prices are in it). */
const DEFAULT_CURRENCY = 'USD';
const currencyOf = () => String(credential('private', 'antigravity')?.currency || DEFAULT_CURRENCY).toUpperCase();
// Rows written before usage had a currency were billed in the connection's.
db.prepare("UPDATE usage SET currency=? WHERE provider='gemini' AND currency=''").run(currencyOf());

const harness = defineHarness({
 id: 'antigravity',
 label: 'Antigravity',
 description: 'Google Antigravity 的命令行（agy），在任务容器里运行；用 Gemini API Key，经控制服务中转，容器里没有密钥。',
 connection: {kind: 'antigravity', fields: [
  {key: 'apiKey', label: 'Gemini API Key（AI Studio）', secret: true, required: true},
  {key: 'model', label: '模型（agy models 列出的名字）', placeholder: 'gemini-3-pro'},
  {key: 'endpoint', label: '接口地址', placeholder: DEFAULT_ENDPOINT},
  {key: 'inputPrice', label: '输入单价（每百万 token，按计价币种）', type: 'number'},
  {key: 'outputPrice', label: '输出单价（每百万 token，按计价币种）', type: 'number'},
  {key: 'cachePrice', label: '缓存命中单价（每百万 token，按计价币种）', type: 'number'},
  {key: 'currency', label: '计价币种（ISO 代码，默认 USD）', placeholder: 'USD'},
 ]},
 models: {defaults: {work: 'gemini-3-pro'}},
 launch: {where: 'container', runner: 'run.mjs'},
 ready() {
  if (!existsSync(BIN)) return {ok: false, reason: '服务器上还没有安装 agy'};
  return credential('private', 'antigravity')?.apiKey ? {ok: true} : {ok: false, reason: '没有配置 Gemini API Key'};
 },
 hasSession: home => existsSync(join(home, 'antigravity', 'conversation.json')),
 relayed: true,
 relayRoutes: ['/gemini/'],
 // Gemini API relay: every path under /gemini/ goes to the configured endpoint with the real key; usage is read from
 // usageMetadata (the last one in a stream).
 brokerRoutes(broker, {worker}) {
  const relay = async (req: any, reply: any) => {
   // The Gemini client sends its "API key" (here: this task's token) as x-goog-api-key or ?key=.
   const k = req.headers['x-goog-api-key'] || req.query?.key;
   if (k && !req.headers.authorization) req.headers.authorization = `Bearer ${k}`;
   const w = worker(req);
   if (w.task.executor !== 'antigravity') return reply.code(403).send({error: {message: '当前执行器不允许使用 Gemini 接口'}});
   const config = credential('private', 'antigravity');
   if (!config?.apiKey) return reply.code(409).send({error: {message: '缺少 Gemini 模型配置'}});
   // The client's ?key= (its task token) is dropped; the real key goes in the header.
   const path = String(req.url).replace(/^\/gemini/, '').replace(/([?&])key=[^&]*&?/, '$1');
   const url = String(config.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '') + path;
   const id = randomUUID();
   db.prepare('INSERT INTO usage(id,task_id,space_id,provider,month,reserved,status,created,currency) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, w.task_id, w.space_id, 'gemini', monthKey(), 0, 'reserved', now(), currencyOf());
   let upstream: Response;
   try {
    upstream = await fetch(url, {
     method: req.method,
     headers: {'content-type': 'application/json', 'x-goog-api-key': config.apiKey, accept: req.headers.accept || '*/*'},
     body: req.method === 'GET' ? undefined : JSON.stringify(req.body ?? {}),
     redirect: 'error',
     signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
   } catch {
    db.prepare("UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id);
    return reply.code(502).send({error: {message: '模型服务连接失败'}});
   }
   if (!upstream.ok || !upstream.body) {
    const text = await upstream.text();
    db.prepare("UPDATE usage SET reserved=0,status='rejected' WHERE id=?").run(id);
    keyRefused('antigravity', upstream.status, text, w.space_id, w.task_id);
    event('error', `Gemini 模型服务返回 ${upstream.status}：${text.slice(0, 200)}`, w.space_id, w.task_id);
    return reply.code(upstream.status).header('content-type', upstream.headers.get('content-type') || 'application/json').send(text);
   }
   const ctype = upstream.headers.get('content-type') || '';
   if (!ctype.includes('event-stream') && !/alt=sse/.test(path)) {
    const text = await upstream.text();
    try { settle(config, id, JSON.parse(text).usageMetadata); } catch { settle(config, id, null); }
    return reply.header('content-type', ctype || 'application/json').send(text);
   }
   // Stream through; the last usageMetadata in the stream is the round's usage.
   const {Readable} = await import('node:stream');
   const node = Readable.fromWeb(upstream.body as any);
   let pending = '', usage: any = null;
   node.on('data', (c: Buffer) => {
    pending += c.toString();
    let n;
    while ((n = pending.indexOf('\n')) >= 0) {
     const line = pending.slice(0, n);
     pending = pending.slice(n + 1);
     if (!line.startsWith('data:')) continue;
     try { const d = JSON.parse(line.slice(5)); if (d.usageMetadata) usage = d.usageMetadata; } catch {}
    }
   });
   node.on('end', () => settle(config, id, usage));
   node.on('error', () => db.prepare("UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id));
   return reply.header('content-type', ctype || 'text/event-stream').header('cache-control', 'no-cache').send(node);
  };
  for (const m of ['GET', 'POST'] as const) broker.route({method: m, url: '/gemini/*', bodyLimit: 64 * 1024 * 1024, handler: relay});
 },
});
export default harness;
