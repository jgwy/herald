import {t as tr} from '../../core/sdk.ts';
// Pi Coding Agent harness: runs inside the task container (run.mjs) in `pi --mode rpc` or `pi --mode json`.
// Delegates /v1/pi/* to the universal Model Relay Engine via SDK.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '../../core/sdk.ts';

const configOf = () => sdk.credential('private', 'pi');

const harness = sdk.defineHarness({
 id: 'pi',
 label: 'Pi',
 get description() { return tr("Run Pi Coding Agent CLI in a task container with RPC or JSON mode. The host relays and meters model requests.", "Pi Coding Agent CLI，在任务容器里运行（支持 rpc 与 json 模式）；模型调用经控制服务中转计费。"); },
 connection: {
  kind: 'pi',
  fields: [
   {key: 'endpoint', get label() { return tr("Endpoint (OpenAI or Anthropic compatible)", "接口地址（OpenAI / Anthropic 兼容）"); }, required: true, placeholder: 'https://api.openai.com/v1'},
   {key: 'apiKey', label: 'API Key', secret: true, required: true},
   {key: 'fallbackKeys', get label() { return tr("Fallback API keys (comma or newline separated, used when quota runs out)", "备用 API Key（逗号或换行分隔，额度用尽后自动切换）"); }, secret: true},
   {key: 'provider', get label() { return tr("Protocol (openai or anthropic, default openai)", "协议类型（openai 或 anthropic，默认 openai）"); }, placeholder: 'openai'},
   {key: 'model', get label() { return tr("Model", "模型"); }, required: true},
   {key: 'mode', get label() { return tr("Mode (rpc or json, default rpc)", "运行模式（rpc 或 json，默认 rpc）"); }, placeholder: 'rpc'},
   {key: 'inputPrice', get label() { return tr("Input price per million tokens", "输入单价（每百万 token，按计价币种）"); }, type: 'number'},
   {key: 'outputPrice', get label() { return tr("Output price per million tokens", "输出单价（每百万 token，按计价币种）"); }, type: 'number'},
   {key: 'cachePrice', get label() { return tr("Cache read price per million tokens", "缓存命中单价（每百万 token，按计价币种）"); }, type: 'number'},
   {key: 'cacheWritePrice', get label() { return tr("Cache write price per million tokens", "缓存写入单价（每百万 token，按计价币种）"); }, type: 'number'},
   {key: 'currency', get label() { return tr("Currency (ISO code, default USD)", "计价币种（ISO 代码，默认 USD）"); }, placeholder: 'USD'},
  ],
 },
 mcpTransports: ['stdio', 'http', 'sse'],
 launch: {where: 'container', runner: 'run.mjs'},
 model: () => configOf()?.model,
 input: (_task, _space, protocol) => {
  if (protocol) return {provider: protocol, piMode: 'rpc'};
  const cfg = configOf();
  return {
   provider: cfg?.provider === 'anthropic' ? 'anthropic' : 'openai',
   piMode: cfg?.mode === 'json' ? 'json' : 'rpc',
   model: cfg?.model || '',
  };
 },
 ready: () => {
  const cfg = configOf();
  if (!cfg?.apiKey) return {ok: false, reason: tr("Configure a Pi model connection first.", "没有配置 Pi 模型连接")};
  if (!cfg?.endpoint) return {ok: false, reason: tr("Configure the Pi endpoint first.", "没有配置 Pi 接口地址")};
  if (!cfg?.model?.trim()) return {ok: false, reason: tr("Configure a Pi model name first.", "没有配置 Pi 模型名称")};
  return {ok: true};
 },
 hasSession: (home, _key, scope) => existsSync(join(home, 'pi', scope || '', 'session.json')),
 executionProfiles: ['openai','anthropic'],
 relayed: true,
 relayRoutes: ['/v1/pi/'],
 brokerRoutes(broker, ctx) {
  sdk.executionRelay({
   id: 'pi',
   label: 'Pi',
   db: sdk.db,
   getConfig: configOf,
   monthKey: sdk.monthKey,
   now: sdk.now,
   clearHarnessDown: sdk.clearHarnessDown,
   keyRefused: sdk.keyRefused,
   event: sdk.event,
   getSetting: sdk.getSetting,
   setSetting: sdk.setSetting,
  }).register(broker, '/v1/pi', ctx);
 },
});

export default harness;
