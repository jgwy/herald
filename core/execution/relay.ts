import {t as tr} from '../i18n/server.ts';
// Attach independent relay instances to one harness route. The authenticated worker's task row
// selects the channel. Neither the submitted model nor any request header can choose a credential.
import {createModelRelay, type ModelRelayOptions} from '../protocols/model-relay.ts';
import {emitExecutionUsage} from '../extension-hooks.ts';
import {clearHarnessDown, executionStillAllowed, executionRouteStatus, rejectExecutionKey, setLimited} from '../harness-state.ts';
import {executionAttempt, executionBinding, executionCredential, executionKey, executionSnapshot, matchesExecution,
 type ExecutionProfile, type ExecutionProvider} from './profiles.ts';

const REFUSAL_COOLDOWN_MS = 60_000;
type Relay = ReturnType<typeof createModelRelay>;

function channel(opts: ModelRelayOptions, p: ExecutionProfile, provider: ExecutionProvider) {
 const key = executionKey(p.id);
 return createModelRelay({
  ...opts, id: key, provider: key, allowedExecutors: [p.harness], label: `${opts.label || opts.id}/${p.id}`,
  cooldownSettingKey: 'relayKeyCooldowns:' + key, hideUpstreamErrors: true,
  getConfig() {
   const secret = executionCredential(provider);
   return secret && {
    ...secret, endpoint: provider.endpoint, provider: provider.protocol, model: p.model,
    inputPrice: p.inputPrice, outputPrice: p.outputPrice, cachePrice: p.cachePrice,
    cacheWritePrice: p.cacheWritePrice, currency: p.currency,
   };
  },
  adjustRequest(body, config, worker, protocol) {
   opts.adjustRequest?.(body, config, worker, protocol);
   if (protocol === 'gemini') {
    // The Gemini model belongs in the URL. A runner may not supply a second choice in its body.
    delete body.model;
    return;
   }
   body.model = p.model;
   if (!p.effort) return;
   if (protocol === 'messages') body.output_config = {...body.output_config, effort: p.effort};
   else if (protocol === 'responses') body.reasoning = {...body.reasoning, effort: p.effort};
   else body.reasoning_effort = p.effort;
  },
  keyRefused(_id, status, _text, space, task) {
   if ([401, 402, 403].includes(status)) rejectExecutionKey(p, status, space, task);
   else if (status === 429 || status >= 500) setLimited(key, new Date(Date.now() + REFUSAL_COOLDOWN_MS).toISOString());
  },
  clearHarnessDown,
 }, emitExecutionUsage);
}

/** Restrict the route to generation methods and derive the upstream model from the bound profile. */
function profilePath(path: string, p: ExecutionProfile, provider: ExecutionProvider) {
 if (provider.protocol === 'gemini') {
  const match = /^\/(?:(v1beta|v1)\/)?models\/[A-Za-z0-9][A-Za-z0-9._-]{0,255}:(generateContent|streamGenerateContent)(\?alt=sse)?$/.exec(path);
  if (!match || (match[3] && match[2] !== 'streamGenerateContent')) return null;
  const version = /\/v1(?:beta)?\/?$/.test(provider.endpoint) ? '' : '/' + (match[1] || 'v1beta');
  return `${version}/models/${p.model}:${match[2]}${match[2] === 'streamGenerateContent' ? '?alt=sse' : ''}`;
 }
 const allowed = provider.protocol === 'anthropic' ? /^\/(?:v1\/)?messages$/ : /^\/(?:v1\/)?(?:chat\/completions|responses)$/;
 return allowed.test(path) ? path : null;
}

/** Like createModelRelay for a harness that opts into executionProfiles. The native connection
 *  still handles tasks that were dispatched without a profile, including pre-upgrade runs. */
export function executionRelay(opts: ModelRelayOptions) {
 const native = createModelRelay(opts, emitExecutionUsage);
 const channels = new Map<string, {binding: string, relay: Relay}>();
 const handle: Relay['handle'] = async (req, reply, w, path, recheck) => {
  const task = w?.task;
  if (!task?.execution_profile) return native.handle(req, reply, w, path, recheck);
  const pool = executionSnapshot();
  const p = pool.byId.get(task.execution_profile);
  const provider = p && pool.providers.get(p.provider);
  const binding = p && provider && executionBinding(p, provider);
  if (!p || !provider || !binding || task.status !== 'running' || task.executor !== opts.id || p.harness !== task.executor
   || task.execution_provider !== provider.id || w.space_id !== task.space_id
   || !matchesExecution(p, task.space_id, task.execution_role)
   || task.execution_binding !== executionAttempt(binding, w.token) || !executionRouteStatus(p, pool).ready) {
   return reply.code(403).send({error: tr("This execution profile is unavailable for this run.", "本轮执行档案不可用")});
  }
  const upstream = profilePath(path, p, provider);
  if (!upstream) return reply.code(403).send({error: tr("The selected profile does not support this model endpoint.", "当前执行档案不支持此模型接口")});
  let slot = channels.get(p.id);
  if (!slot || slot.binding !== binding) {
   for (const id of channels.keys()) if (!pool.byId.has(id)) channels.delete(id);
   slot = {binding, relay: channel(opts, p, provider)};
   channels.set(p.id, slot);
  }
  return slot.relay.handle(req, reply, w, upstream, () => {
   recheck?.();
   if (!executionStillAllowed({id:p.harness,profile:p,binding},task.space_id,task.execution_role)) {
    throw Error('Execution profile changed');
   }
  });
 };
 const register = (...[broker, prefix, ctx]: Parameters<Relay['register']>) => native.register(broker, prefix, ctx, handle);
 return {handle, register};
}
