// Execution profiles can send work from any space to a model service. Only an unrestricted owner may manage them.
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {requireRole, writableSpaces} from '../auth/guard.ts';
import {
 executionConfig, executionCredentialKind, executionKey, executionSnapshot,
 parseExecutionConfig, type ExecutionConfig,
} from '../execution/profiles.ts';
import {allHarnesses, clearLimited, executionProfileStatus, harnessOf, harnessState, ROLES} from '../harness.ts';
import {profile} from '../profile.mjs';
import {systemMessage} from '../i18n/errors.ts';
import {db, event, getSetting, hash, saveCredential, setSetting} from '../store.ts';

const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), {statusCode});
const kinds = ['providers', 'profiles'] as const;
const disabledSchema = z.strictObject({
 providers: z.array(z.string()).default([]), profiles: z.array(z.string()).default([]),
});
const secret = z.string().trim().min(1).max(8192).regex(/^[!-~]+$/);
const updateSchema = z.strictObject({
 revision: z.string(),
 config: z.strictObject({providers: z.array(z.unknown()), profiles: z.array(z.unknown())}).optional(),
 credentials: z.array(z.union([
  z.strictObject({id: z.string(), apiKey: secret, fallbackKeys: z.array(secret).max(64).optional()}),
  z.strictObject({id: z.string(), revoke: z.literal(true)}),
 ])).max(256).default([]),
});
const toggleSchema = z.strictObject({
 revision: z.string(), kind: z.enum(kinds), id: z.string(), enabled: z.boolean(),
});

function requireOwner(req: unknown) {
 const actor = requireRole(req, ['owner']);
 const allowed = new Set(writableSpaces(actor));
 const spaces = db.prepare('SELECT id,name FROM spaces ORDER BY position,created').all() as {id: string, name: string}[];
 if (!actor.isOwner || spaces.some(s => !allowed.has(s.id))) throw fail('仅限具有完整空间权限的本人管理执行档案', 403);
 return spaces;
}

function snapshot() {
 const config = executionConfig();
 const readOnly = profile.execution != null;
 const disabled = disabledSchema.parse(getSetting('executionDisabled', {}));
 // Include key rotations in optimistic concurrency control without returning keys or a digest of plaintext.
 const keys = db.prepare("SELECT kind,value FROM credentials WHERE space_id='private' AND kind GLOB 'execution:*' ORDER BY kind").all();
 const revision = hash(JSON.stringify([config, readOnly, disabled, keys]));
 return {config, readOnly, disabled, revision};
}

function view(spaces: ReturnType<typeof requireOwner>) {
 const state = snapshot();
 const pool = executionSnapshot();
 const harnesses = allHarnesses().filter(h => h.executionProfiles?.length)
  .map(h => ({id: h.id, label: h.label, protocols: h.executionProfiles}));
 const runtime = harnessState();
 const status = Object.fromEntries(pool.profiles.map(p => {
  const current = executionProfileStatus(p, pool, runtime);
  return [p.id, current.reason ? {...current, reason: systemMessage(current.reason)} : current];
 }));
 const saved = state.config.providers.filter(pool.hasCredential).map(p => p.id);
 return {...state, spaces, harnesses, status, saved};
}

function validateConfig(raw: unknown, spaces: ReturnType<typeof requireOwner>) {
 const config = parseExecutionConfig(raw);
 const providers = new Map(config.providers.map(p => [p.id, p]));
 const ids = new Set(spaces.map(s => s.id));
 for (const p of config.profiles) {
  const provider = providers.get(p.provider)!;
  if (!harnessOf(p.harness)?.executionProfiles?.includes(provider.protocol)) throw fail(`档案 ${p.id} 需要支持 ${provider.protocol} 协议的执行器`);
  if (p.roles?.some(r => !ROLES.includes(r))) throw fail(`档案 ${p.id} 包含未知任务类型`);
  if (p.spaces?.some(s => !ids.has(s))) throw fail(`档案 ${p.id} 包含未知空间`);
 }
 return config;
}

function applyUpdate(state: ReturnType<typeof snapshot>, next: ExecutionConfig, keys: z.infer<typeof updateSchema>['credentials']) {
 const changes = new Map(keys.map(k => [k.id, k]));
 if (changes.size !== keys.length || keys.some(k => !next.providers.some(p => p.id === k.id))) {
  throw fail('凭据必须对应唯一、已声明的服务商');
 }
 const before = new Map(state.config.providers.map(p => [p.id, p]));
 for (const p of next.providers) {
  const old = before.get(p.id);
  if (old && (p.endpoint !== old.endpoint || p.protocol !== old.protocol) && !changes.has(p.id)) {
   throw fail('更换地址或协议时，请同时填写新密钥或撤销原凭据');
  }
 }
 const touched = {providers: new Set(changes.keys()), profiles: new Set<string>()};
 for (const kind of kinds) {
  const rows = new Map(next[kind].map(p => [p.id, p]));
  for (const old of state.config[kind]) {
   if (JSON.stringify(rows.get(old.id)) !== JSON.stringify(old)) touched[kind].add(old.id);
  }
  if (!state.readOnly) state.disabled[kind] = state.disabled[kind].filter(id => rows.has(id));
 }
 protectRunning(touched);
 const remove = db.prepare("DELETE FROM credentials WHERE space_id='private' AND kind=?");
 for (const id of before.keys()) {
  if (!next.providers.some(p => p.id === id)) remove.run(executionCredentialKind(id));
 }
 for (const {id, endpoint, protocol} of next.providers) {
  const change = changes.get(id);
  const kind = executionCredentialKind(id);
  if (change && 'apiKey' in change) {
   saveCredential('private', kind, {endpoint, protocol, apiKey: change.apiKey, fallbackKeys: change.fallbackKeys});
  } else if (change || !before.has(id)) remove.run(kind);
 }
 for (const p of state.config.profiles) {
  if (changes.has(p.provider) || !next.profiles.some(n => n.id === p.id && n.provider === p.provider)) clearLimited(executionKey(p.id));
 }
 if (!state.readOnly) {
  setSetting('executionConfig', next);
  setSetting('executionDisabled', state.disabled);
 }
}

function protectRunning(touched: Record<typeof kinds[number], Set<string>>) {
 const running = db.prepare("SELECT execution_profile, execution_provider FROM tasks WHERE status='running'").all();
 if (running.some(t => touched.profiles.has(String(t.execution_profile ?? '')) || touched.providers.has(String(t.execution_provider ?? '')))) {
  throw fail('正在运行的任务仍在使用此档案或服务商，请在任务结束后重试', 409);
 }
}

function write(req: unknown, body: unknown, toggle: boolean) {
 const spaces = requireOwner(req);
 db.exec('BEGIN IMMEDIATE');
 try {
  const state = snapshot();
  const input = toggle ? toggleSchema.parse(body) : updateSchema.parse(body);
  if (input.revision !== state.revision) throw fail('配置已更新，请刷新后重试', 409);
  if ('kind' in input) {
   const {kind, id, enabled} = input;
   const item = state.config[kind].find(p => p.id === id);
   if (!item) throw fail('找不到此服务商或档案', 404);
   if (enabled && item.enabled === false) throw fail('请先在配置中启用此项');
   const disabled = new Set(state.disabled[kind]);
   if (!enabled) protectRunning({providers: new Set(), profiles: new Set(), [kind]: new Set([id])});
   if (enabled) disabled.delete(id);
   else disabled.add(id);
   setSetting('executionDisabled', {...state.disabled, [kind]: [...disabled]});
  } else {
   if (state.readOnly && input.config) throw fail('部署文件已声明执行配置，无法从看板覆盖', 409);
   if (!input.config && !input.credentials.length) throw fail('请指定配置或凭据');
   applyUpdate(state, input.config ? validateConfig(input.config, spaces) : state.config, input.credentials);
  }
  const result = view(spaces);
  db.exec('COMMIT');
  event('config', toggle ? '本人调整了执行档案或服务商的启用状态' : '本人更新了执行档案或服务商配置');
  return result;
 } catch (error) {
  if (db.isTransaction) db.exec('ROLLBACK');
  if (error instanceof z.ZodError) {
   const issue = error.issues[0];
   throw fail(issue.code === 'custom' ? issue.message : `请检查 ${issue.path.join('.') || '执行配置'} 的格式和取值`);
  }
  throw error;
 }
}

export function executionRoutes(app: FastifyInstance) {
 app.get('/api/execution', async req => view(requireOwner(req)));
 app.put('/api/execution', async req => write(req, req.body, false));
 app.patch('/api/execution', async req => write(req, req.body, true));
}
