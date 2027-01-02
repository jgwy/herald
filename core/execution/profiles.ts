// Only declarative, non-secret data belongs here. Each provider owns a sealed host credential.
import {z} from 'zod';
import {profile} from '../profile.mjs';
import {db, credential, getSetting, hash} from '../store.ts';
import {validateUpstreamBaseUrl} from '../protocols/model-relay.ts';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const endpoint = z.string().trim().max(2048).refine(value => {
 try {
  const url = validateUpstreamBaseUrl(value);
  return !url.search && !url.hash && !/[\r\n\t]/.test(value);
 } catch { return false; }
}, '需要 HTTPS 服务地址或本地测试地址，不能含凭据、参数或片段');
const providerSchema = z.strictObject({
 id, endpoint, protocol: z.enum(['openai', 'anthropic', 'gemini']), enabled: z.boolean().optional(),
});
const price = z.number().nonnegative().optional();
const scope = z.array(z.string().trim().min(1).max(128)).nonempty().max(512).optional();
const profileSchema = z.strictObject({
 id, harness: id, provider: id, enabled: z.boolean().optional(),
 model: z.string().trim().min(1).max(256).regex(/^[^\s\x00-\x1f]+$/),
 roles: scope, spaces: scope,
 effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
 cacheTtlMs: z.number().int().nonnegative().optional(),
 currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
 inputPrice: price, outputPrice: price, cachePrice: price, cacheWritePrice: price,
});
const GEMINI_MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const configSchema = z.strictObject({
 providers: z.array(providerSchema).max(256).default([]),
 profiles: z.array(profileSchema).max(1024).default([]),
}).superRefine(({providers, profiles}, ctx) => {
 const protocols = new Map(providers.map(p => [p.id, p.protocol]));
 if (protocols.size !== providers.length) ctx.addIssue({code: 'custom', message: '服务商 ID 重复'});
 if (new Set(profiles.map(p => p.id)).size !== profiles.length) ctx.addIssue({code: 'custom', message: '执行档案 ID 重复'});
 for (const p of profiles) {
  if (protocols.get(p.provider) === 'gemini' && (!GEMINI_MODEL.test(p.model) || p.model.includes('..'))) {
   ctx.addIssue({code: 'custom', message: 'Gemini 模型名须为单个模型 ID，不含路径或查询参数'});
  }
  if (!protocols.has(p.provider)) ctx.addIssue({code: 'custom', message: '执行档案引用了未知服务商'});
 }
});

export type ExecutionProvider = z.infer<typeof providerSchema>;
export type ExecutionProfile = z.infer<typeof profileSchema>;
export type ExecutionConfig = z.infer<typeof configSchema>;

/** A ready profile in the selected harness. Policy scopes and connection data stay on the host. */
export type ExecutionCandidate = Readonly<Pick<ExecutionProfile,
 'id' | 'provider' | 'model' | 'effort' | 'cacheTtlMs' | 'currency' | 'inputPrice' | 'outputPrice' | 'cachePrice' | 'cacheWritePrice'
> & {protocol: ExecutionProvider['protocol']}>;
export type ExecutionSelection = Readonly<{
 team: import('../team/context.ts').TeamContext;
 role: string;
 harness: string;
 candidates: readonly ExecutionCandidate[];
}>;

export const parseExecutionConfig = (raw: unknown): ExecutionConfig => configSchema.parse(raw);
// Compare the source value on every read so rollbacks and live edits are
// immediately visible. Only validated, non-secret catalog data is reused.
function catalog(raw: string) {
 const config = parseExecutionConfig(JSON.parse(raw));
 for (const p of config.profiles) {
  if (p.spaces) Object.freeze(p.spaces);
  if (p.roles) Object.freeze(p.roles);
  Object.freeze(p);
 }
 for (const provider of config.providers) Object.freeze(provider);
 Object.freeze(config.profiles);
 Object.freeze(config.providers);
 Object.freeze(config);
 return {raw, config, byId: new Map(config.profiles.map(p => [p.id, p])),
  providers: new Map(config.providers.map(p => [p.id, p]))};
}
let cached: ReturnType<typeof catalog> | undefined;
function currentCatalog() {
 const raw = profile.execution != null ? JSON.stringify(profile.execution)
  : String(db.prepare("SELECT value FROM settings WHERE key='executionConfig'").get()?.value ?? '{}');
 if (cached?.raw !== raw) cached = catalog(raw);
 return cached;
}
export const executionConfig = () => currentCatalog().config;
export const executionProfile = (id: string) => currentCatalog().byId.get(id);
export const executionProviders = () => structuredClone(executionConfig().providers);
export const executionProfiles = () => structuredClone(executionConfig().profiles);
export const executionCredentialKind = (providerId: string) => 'execution:' + id.parse(providerId);
/** A saved key cannot follow an endpoint edit or a different deployment declaration with the same id. */
export function executionCredential(provider: ExecutionProvider) {
 const value = credential('private', executionCredentialKind(provider.id));
 if (!value?.apiKey?.trim() || value.endpoint !== provider.endpoint || value.protocol !== provider.protocol) return null;
 return {apiKey: value.apiKey as string, fallbackKeys: value.fallbackKeys as string | string[] | undefined};
}
export const executionKey = (profileId: string) => 'profile:' + profileId;
export const executionBinding = (p: ExecutionProfile, provider: ExecutionProvider) => hash(JSON.stringify([p, provider]));
// Bind the policy to one attempt even if a previous worker is still shutting down.
export const executionAttempt = (binding: string, workerTokenHash: string) => hash(binding + ':' + workerTokenHash);
export const matchesExecution = (p: ExecutionProfile, space: string, role: string) =>
 (!p.spaces || p.spaces.includes(space)) && (!p.roles || p.roles.includes(role));

/** Disabled profiles stay in the routing policy so a paused pool cannot fall through to a native login. */
export function executionSnapshot() {
 const {config, providers, byId} = currentCatalog();
 const disabled = config.profiles.length ? getSetting('executionDisabled', {}) : {};
 const pausedProviders = new Set(disabled?.providers);
 const pausedProfiles = new Set(disabled?.profiles);
 const enabled = (p: ExecutionProfile) => p.enabled !== false && providers.get(p.provider)?.enabled !== false
  && !pausedProviders.has(p.provider) && !pausedProfiles.has(p.id);
 // Cache only presence within a synchronous dispatch or status query.
 const saved = new Map<string, boolean>();
 function hasCredential(provider: ExecutionProvider) {
  if (!saved.has(provider.id)) saved.set(provider.id, !!executionCredential(provider));
  return saved.get(provider.id)!;
 }
 return {profiles: config.profiles, byId, providers, enabled, hasCredential};
}
