import {t as tr} from '../../core/sdk.ts';
// Codex CLI: runs inside the task container (run.mjs); every model request goes through the unified ModelRelay
// (/v1/responses, OpenAI Responses API), which validates the upstream URL, adds the real key, rotates fallback keys,
// closes unclosed streamed output items before response.completed, and records usage at list/long-context price.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {
 clearHarnessDown, createModelRelay, credential, db, defineHarness, event, getSetting,
 keyRefused, monthKey, now, receiptReminder, root, setLimited, setSetting,
 type RelayConfig, type RelayProtocol, type RelayUsage,
} from '../../core/sdk.ts';
const NO_CHANNEL_PAUSE_MS = 6 * 3600e3;

let cachedCodexVersion: string | null | undefined;
function codexVersion(): string | null {
 if (cachedCodexVersion !== undefined) return cachedCodexVersion;
 cachedCodexVersion = null;
 for (const p of ['/opt/tools/codex/node_modules/@openai/codex/package.json', join(root, 'tools', 'codex', 'node_modules', '@openai', 'codex', 'package.json')]) {
  try {
   if (existsSync(p)) {
    const v = JSON.parse(readFileSync(p, 'utf8'))?.version;
    if (typeof v === 'string' && v) { cachedCodexVersion = v; break; }
   }
  } catch {}
 }
 return cachedCodexVersion;
}

/** Over this many input tokens the provider charges the long-context rate: input ×2, output ×1.5. */
const LONG_CONTEXT_TOKENS = 272000, LONG_INPUT_FACTOR = 2, LONG_OUTPUT_FACTOR = 1.5;

/** Tiered Responses pricing: applies long-context multipliers above LONG_CONTEXT_TOKENS. */
function computeCodexCost(config: RelayConfig, _protocol: RelayProtocol, usage: RelayUsage) {
 const input = Number(usage.input_tokens);
 const output = Number.isFinite(usage.output_tokens) ? Number(usage.output_tokens) : 0;
 const cached = Number.isFinite(usage.cached_tokens) ? Number(usage.cached_tokens) : 0;
 const written = Number.isFinite(usage.cache_write_tokens) ? Number(usage.cache_write_tokens) : 0;
 const long = input > LONG_CONTEXT_TOKENS, k = long ? LONG_INPUT_FACTOR : 1, ko = long ? LONG_OUTPUT_FACTOR : 1;
 const fresh = Math.max(0, input - cached - written);
 const cost = (fresh * (config.inputPrice || 0) * k + cached * (config.cachePrice || 0) * k + written * (config.cacheWritePrice || 0) * k
  + output * (config.outputPrice || 0) * ko) / 1e6;
 return {cost, totalInput: input, output, cached, written};
}

/** The request as the relay sends it on: configured model, receipt reminder, low verbosity, live web search. */
function adjustRequest(b: any, config: RelayConfig, w: any) {
 b.model = config.model || b.model;
 const r = receiptReminder(w.task);
 if (r && Array.isArray(b.input)) b.input = [...b.input, {type: 'message', role: 'user', content: [{type: 'input_text', text: r}]}];
 // Short, direct answers regardless of Codex's own defaults.
 b.text = {...(b.text && typeof b.text === 'object' ? b.text : {}), verbosity: 'low'};
 // Codex does not know this model supports hosted web search, so the relay adds the tool (the gateway runs it).
 // Codex's default is cached-only search, which this gateway cannot serve: always offer live search instead.
 if (Array.isArray(b.tools)) {
  b.tools = [...b.tools.filter((x: any) => !String(x?.type || '').startsWith('web_search')), {type: 'web_search'}];
 } else if (b.tools === undefined) b.tools = [{type: 'web_search'}];
}

/**
 * Some gateway channels stream only added / delta / completed and never response.output_item.done,
 * which Codex builds its turn from. Close any unclosed output item before response.completed / response.incomplete.
 */
function createCloseOpenItemsTransformer() {
 const closed = new Set<number>();
 return (ev: string) => {
  const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
  let j: any;
  try { j = JSON.parse(data); } catch { return ev; }
  if (j.type === 'response.output_item.done') closed.add(Number(j.output_index));
  if (j.type !== 'response.completed' && j.type !== 'response.incomplete') return ev;
  let pre = '';
  const output = Array.isArray(j.response?.output) ? j.response.output : [];
  output.forEach((item: any, i: number) => {
   if (closed.has(i)) return;
   closed.add(i);
   pre += `event: response.output_item.done\ndata: ${JSON.stringify({type: 'response.output_item.done', output_index: i, item})}\n\n`;
  });
  return pre + ev;
 };
}

/** What the connection bills in (ISO code; prices are in it). */
const DEFAULT_CURRENCY = 'USD';
const currencyOf = () => String(credential('private', 'codex')?.currency || DEFAULT_CURRENCY).toUpperCase();
// Rows written before usage had a currency were billed in the connection's.
db.prepare("UPDATE usage SET currency=? WHERE provider='codex' AND currency=''").run(currencyOf());

const codexRelay = createModelRelay({
 id: 'codex',
 provider: 'codex',
 label: 'Codex',
 defaultProtocol: 'responses',
 defaultCurrency: DEFAULT_CURRENCY,
 db,
 getConfig: () => credential('private', 'codex'),
 monthKey,
 now,
 clearHarnessDown,
 event,
 getSetting,
 setSetting,
 adjustRequest,
 computeCost: computeCodexCost,
 createSseEventTransformer: createCloseOpenItemsTransformer,
 keyRefused(id, status, text, spaceId, taskId) {
  if (status >= 500 && /No available channel/i.test(text)) {
   setLimited('codex', new Date(Date.now() + NO_CHANNEL_PAUSE_MS).toISOString());
  }
  keyRefused(id, status, text, spaceId, taskId);
 },
});

const harness = defineHarness({
 id: 'codex',
 label: 'Codex',
 get description() { return tr("Run Codex CLI in a task container. The host relays and meters model requests and keeps API keys outside the container.", "OpenAI 的 Codex CLI，在任务容器里运行；模型调用经控制服务中转计费，容器里没有模型密钥。"); },
 connection: {kind: 'codex', fields: [
  {key: 'endpoint', get label() { return tr("Endpoint (OpenAI Responses compatible)", "接口地址（OpenAI Responses 兼容）"); }, required: true},
  {key: 'apiKey', label: 'API Key', secret: true, required: true},
  {key: 'fallbackKeys', get label() { return tr("Fallback API keys (comma or newline separated, used when quota runs out)", "备用 API Key（逗号或换行分隔，额度用尽后自动切换）"); }, secret: true},
  {key: 'model', get label() { return tr("Model (leave blank for profile.models.defaults.codex)", "模型（留空用部署默认 profile.models.defaults.codex）"); }},
  {key: 'inputPrice', get label() { return tr("Input price per million tokens", "输入单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'outputPrice', get label() { return tr("Output price per million tokens", "输出单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'cachePrice', get label() { return tr("Cache read price per million tokens", "缓存命中单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'cacheWritePrice', get label() { return tr("Cache write price per million tokens", "缓存写入单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'currency', get label() { return tr("Currency (ISO code, default USD)", "计价币种（ISO 代码，默认 USD）"); }, placeholder: 'USD'},
 ]},
 mcpTransports: ['stdio', 'http'],
 launch: {where: 'container', runner: 'run.mjs'},
 ready: () => credential('private', 'codex')?.apiKey ? {ok: true} : {ok: false, reason: tr("Configure a Codex model connection first.", "没有配置 Codex 模型连接")},
 status: () => ({codexVersion: codexVersion()}),
 hasSession: home => existsSync(join(home, 'codex', 'sessions')),
 limitReset: err => /No available channel/i.test(String(err || '')) ? new Date(Date.now() + NO_CHANNEL_PAUSE_MS).toISOString() : null,
 relayed: true,
 relayRoutes: ['/v1/responses'],
 brokerRoutes(broker, ctx) {
  codexRelay.registerRoute(broker, '/v1/responses', ctx);
 },
});
export default harness;
