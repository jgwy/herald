import {checkCapabilities, importWithCapabilities, registerCapabilities, unregisterCapabilities} from './access/capabilities.ts';
// Finding, loading and registering extensions (loadExtensions, readExtension, checkNames); the registry the lookups read.
// Part of the extensions facade (extensions.ts).
import {builtInActions,hostAction} from './host-actions.ts';
import {modules, selectModules} from './modules.ts';
import {externalDirs, serverEntry} from './extension-paths.ts';
import './sdk/register.ts';
import {isAsyncFunction} from 'node:util/types';
import {requireCompatible, satisfies} from './version.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {validateLocalePack} from './i18n/shared.ts';
import {setExtensionLocaleLookup} from './i18n/server.ts';
import {channelOf} from './channel.ts';
import {basename, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {db, extraConnectors, now, root} from './store.ts';
import {profile} from './profile.mjs';
import {fingerprint, installedExtensions, rememberDataDirs, saveInstalled, versionDir} from './ext-store.ts';
import {CORE_CONNECTORS, type ConnectorDef, type ExtensionTool, type HeraldExtension, type LoadedExtension, type McpTool, type PluginMigration} from './extension-types.ts';
export const extensions: LoadedExtension[] = [];
setExtensionLocaleLookup(name=>extensions.find(e=>e.name===name)?.locales);
export const tools = new Map<string, {ext: LoadedExtension, tool: ExtensionTool, alias?: boolean}>();
export const mcpTools = new Map<string, McpTool>();
export const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

/** A connection card's definition, from an extension or a harness (harness cards register through registerConnectors). */
const otherConnectors = new Map<string, ConnectorDef>();
export function registerConnectors(defs: Record<string, ConnectorDef>) { for (const [id, c] of Object.entries(defs)) { if (connectorOf(id) || CORE_CONNECTORS.includes(id) || channelOf(id)) throw new Error(`连接名不可用：${id}`); otherConnectors.set(id, c); extraConnectors.push({id, scenes: c.scenes || ['private'], order: c.order}); } }
export const connectorOf = (id: string): ConnectorDef | null => { for (const e of extensions) if (e.connectors?.[id]) return e.connectors[id]; return otherConnectors.get(id) || null; };

/** Run after the built-in checks. A veto wins even when an earlier plugin returned true. */
export function pluginAuthorize(actor: any, action: string, resource?: any): boolean | null {
 let allowed: true | null = null;
 for (const e of extensions) {
  if (!e.authorize) continue;
  try {
   const subject = actor?.spaces ? {...actor, spaces: [...actor.spaces]} : actor;
   const target = resource?.roles ? {...resource, roles: [...resource.roles]} : {...resource};
   const decision = e.authorize(subject, action, target);
   if (decision === false) return false;
   if (decision === true) allowed = true;
   else if (decision != null) {
    // Authorization is synchronous. An async or malformed implementation cannot authorize a request.
    void Promise.resolve(decision).catch(() => {});
    return false;
   }
  } catch {
   console.error('[authorize]', e.name, action, '授权检查失败');
   return false;
  }
 }
 return allowed;
}

// Names the core already uses, as broker /tool names, herald-tool actions or MCP tools.
export const RESERVED = new Set(['lark', 'git', 'gitlab', 'github', 'ops', 'guide', 'knowledge-search', 'knowledge-read', 'history', 'company', 'inbox',
 'skills', 'knowledge', 'request', 'send', 'schedule', 'question', 'help', 'bash', 'view_image', 'company_context', 'read_guide', 'recall', 'task_history',
 'list_skills', 'send_message', 'schedule_wake', 'remember', 'request_work', 'herald_ops', 'git_remote', 'owner_config', 'usage', 'read_skill', 'web_search', 'web_fetch']);
// A self-installed extension that takes the service down with it is turned off after this many starts in a row.
const MAX_BOOTS = 5;
export const BOOT_OK_MS = 60000;
/** Compatibility for prior installations. Only load previously approved bytes. */
function selfInstalled(): string[] {
 const list = installedExtensions(), dirs: string[] = [];
 for (const [name, x] of Object.entries(list)) {
  if (x.off) continue;
  try {
   const dir = versionDir(name, x);
   if (fingerprint(dir) !== x.sha256) throw new Error('文件和批准时的指纹不一致');
   x.boots = (x.boots || 0) + 1;
   if (x.boots > MAX_BOOTS) throw new Error(`连续 ${MAX_BOOTS} 次启动后服务没能稳定运行`);
   dirs.push(dir);
  } catch (e: any) {
   x.off = String(e?.message || e).slice(0, 200);
   console.error(`[extension ${name}] 已停用：${x.off}`);
  }
 }
 if (Object.keys(list).length) saveInstalled(list);
 return dirs;
}
/** Folders to load: every folder in $HERALD_EXTENSIONS (explicit), then extensions/* and <data>/extensions/*
 *  (filtered by profile.extensions when it is a list), then the self-installed ones. */
function scanExtensionRoot(base: string, wanted: string[] | null): {dir: string, explicit: boolean}[] {
 if (!existsSync(base)) return [];
 return readdirSync(base, {withFileTypes: true})
  .filter(d => d.isDirectory() && !/^[._]/.test(d.name) && (!wanted || wanted.includes(d.name)))
  .map(d => ({dir: join(base, d.name), explicit: !!wanted}));
}
function folders(): {dir: string, explicit: boolean}[] {
 const wanted: string[] | null = modules.extensions ?? (Array.isArray(profile.extensions) ? profile.extensions.map(String) : null);
 const base = resolve('extensions'), dataBase = resolve(root, 'extensions');
 const local = scanExtensionRoot(base, wanted);
 const dataLocal = dataBase !== base ? scanExtensionRoot(dataBase, wanted) : [];
 const env = externalDirs(process.env.HERALD_EXTENSIONS).map(dir => ({dir, explicit: true}));
 for (const {dir} of env) if (!serverEntry(dir)) console.warn('[extensions] Missing server entry in', dir);
 const installed = (modules.extensions ? [] : selfInstalled()).map(dir => ({dir, explicit: true}));
 const seen = new Set<string>();
 const dirs = [...env, ...local, ...dataLocal, ...installed].filter(f => !seen.has(f.dir) && !!seen.add(f.dir) && !!serverEntry(f.dir));
 return selectModules('extensions',dirs,f=>basename(f.dir));
}

/** Imports every enabled extension once. A broken extension is reported and skipped; the core keeps running. */
let loading: Promise<LoadedExtension[]> | null = null;
export function loadExtensions() { return loading ??= loadAll(); }
async function loadAll() {
 for (const {dir, explicit} of folders()) {
  try {
   const ext = await readExtension(dir);
   if (ext.optIn && !explicit) continue;
   register(ext);
  } catch (e: any) { console.error(`[extension ${basename(dir)}]`, String((e?.expected ? e.message : e?.stack) || e?.message || e).slice(0, 800)); }
 }
 if (extensions.length) console.log(`[extensions] ${extensions.map(e => e.name).join(', ')}`);
 return extensions;
}

/** Imports one extension folder and checks its manifest; nothing is registered. */
export async function readExtension(dir: string): Promise<LoadedExtension> {
 // extension.json: name (= folder), version, description; herald (the core versions it works with), license.
 const manifest = (() => { try { return JSON.parse(readFileSync(join(dir, 'extension.json'), 'utf8')); } catch { throw new Error('缺少或无法解析 extension.json'); } })();
 if (manifest.name !== basename(dir) || !/^\d+\.\d+\.\d+/.test(String(manifest.version)) || !manifest.description) throw new Error('extension.json 要有 name（= 文件夹名）、version（x.y.z）和 description');
 // herald: the kernel versions it was written for (core/version.ts); outside the range it is not loaded.
 const warn = requireCompatible(manifest);
 if (warn) console.warn(`[extension ${basename(dir)}] ${warn}`);
 const entry = serverEntry(dir);
 if (!entry) throw new Error('缺少扩展入口 index.ts、index.mjs 或 index.js');
 const ext: HeraldExtension = await importWithCapabilities(async () => (await import(pathToFileURL(entry).href)).default);
 if (!ext || typeof ext !== 'object') throw new Error('扩展入口缺少默认导出 HeraldExtension');
 // Normalize legacy account hooks before conflict and permission checks.
 if ((ext.cliUserOps && ext.friendOps && ext.cliUserOps !== ext.friendOps) || (ext.cliUserFields && ext.friendFields && ext.cliUserFields !== ext.friendFields)) {
  throw new Error('Specify only one name for each CLI account hook');
 }
 if (ext.friendOps) ext.cliUserOps = ext.friendOps;
 if (ext.friendFields) ext.cliUserFields = ext.friendFields;
 // The folder name is the extension's name everywhere (web components are matched by folder).
 const name = basename(dir);
 if (ext.locales) validateLocalePack(ext.locales);
 if (ext.name && ext.name !== name) throw new Error(`name（${ext.name}）要和文件夹名 ${name} 一致`);
 return Object.assign(ext, {name, dir, manifest});
}

/** Throws when any of its names is taken. `replacing`: names held by this extension count as free. */
export function checkNames(ext: LoadedExtension, replacing?: LoadedExtension) {
 checkCapabilities(ext,replacing);
 if (extensions.some(e => e.name === ext.name && e !== replacing)) throw new Error(`扩展重名：${ext.name}`);
 for (const [id, service] of Object.entries(ext.services || {})) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || !service?.api || typeof service.api !== 'object'
   || satisfies(service.version, '*') !== true) throw new Error('无效的扩展服务：' + id);
 }
 const providers = new Set(extensions.filter(e => e !== replacing).flatMap(e => (e.authProviders || []).map(p => p.id)));
 for (const provider of ext.authProviders || []) {
  const {id} = provider;
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(id) || ['login', 'logout', 'setup', 'status', 'feishu', 'claim', 'avatar'].includes(id) || providers.has(id)) {
   throw new Error(`登录方式名不可用：${id}`);
  }
  if (typeof provider.enabled !== 'function' || typeof provider.routes !== 'function') throw new Error(`登录方式 ${id} 缺少 enabled 或 routes`);
  providers.add(id);
 }
 const schedules = new Set<string>();
 for (const {id, intervalMs, hour, run} of ext.schedules || []) {
  if (typeof id !== 'string' || !id.trim() || schedules.has(id)) throw new Error(`定时任务名不可用：${id}`);
  if (typeof run !== 'function') throw new Error(`定时任务 ${id} 缺少 run`);
  schedules.add(id);
  const valid = intervalMs === undefined
   ? typeof hour === 'number' && Number.isInteger(hour) && hour >= 0 && hour <= 23
   : hour === undefined && Number.isFinite(intervalMs) && intervalMs > 0 && intervalMs <= 2_147_483_647;
  if (!valid) throw new Error(`定时任务 ${id} 需要有效的 intervalMs 或 hour`);
 }
 const taken = (id: string) => (tools.has(id) && tools.get(id)!.ext !== replacing) || (mcpTools.has(id) && !replacing?.mcpTools?.[id]);
 const names = Object.entries(ext.tools || {}).flatMap(([id, tool]) => [id, ...(tool.aliases || [])]);
 for (const id of names) if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || id.startsWith('my_') || RESERVED.has(id) || taken(id) || names.filter(n => n === id).length > 1) throw new Error(`工具名不可用：${id}`);
 for (const [id, tool] of Object.entries(ext.tools || {})) {
  if ((tool.inputSchema as any)?.properties?.tool) throw new Error(`工具 ${id} 的参数不能叫 tool`);
 }
 for (const [id, m] of Object.entries(ext.mcpTools || {})) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || id.startsWith('my_') || RESERVED.has(id) || taken(id) || names.includes(id)) throw new Error(`工具名不可用：${id}`);
  if (!m.dispatch && !m.forward) throw new Error(`MCP 工具 ${id} 要有 forward 或 dispatch`);
 }
 for (const a of Object.keys(ext.ownerActions || {})) if (a==='extension' || builtInActions.includes(a) || hostAction(a) || (extensions.some(e => e.ownerActions?.[a]) && !replacing?.ownerActions?.[a])) throw new Error(`owner_config action 不可用：${a}`);
 for (const c of Object.keys(ext.connectors || {})) if (CORE_CONNECTORS.includes(c) || channelOf(c) || (connectorOf(c) && !replacing?.connectors?.[c])) throw new Error(`连接名不可用：${c}`);
 // The new namespaces too: a name the core handles itself would make the policy check read the extension's flag while
 // the core runs its own operation (e.g. friend op=approve marked memberValue).
 for (const o of Object.keys(ext.cliUserOps || {})) if (CORE_CLI_USER_OPS.includes(o) || (extensions.some(e => e.cliUserOps && Object.hasOwn(e.cliUserOps, o)) && !replacing?.cliUserOps?.[o])) throw new Error(`friend op 不可用：${o}`);
 for (const [kind, core] of Object.entries(CORE_SECTIONS) as [keyof typeof CORE_SECTIONS, string[]][]) {
  for (const s of Object.keys(ext.sections?.[kind] || {})) if (core.includes(s) || (extensions.some(e => (e.sections?.[kind] as any)?.[s]) && !(replacing?.sections?.[kind] as any)?.[s])) throw new Error(`分区名不可用：${kind}.${s}`);
 }
 for (const u of Object.keys(ext.uploadTargets || {})) if (!/^[a-z][a-z0-9-]{0,30}$/.test(u) || UPLOAD_QUERY.includes(u) || (extensions.some(e => e.uploadTargets?.[u]) && !replacing?.uploadTargets?.[u])) throw new Error(`上传目标名不可用：${u}`);
}
/** Names the core keeps for itself in the namespaces extensions extend. */
export const CORE_CLI_USER_OPS = ['list', 'approve', 'revoke', 'role', 'daily', 'rename', 'link', 'issue'];
const CORE_SECTIONS = {context: ['spaces', 'documents', 'tasks', 'messages'], history: ['checkpoints', 'operations'],
 ops: ['help', 'health', 'tasks', 'task', 'events', 'logs', 'sql']};
const UPLOAD_QUERY = ['path', 'offset', 'total'];

/** Applies a plugin's pending SQLite migrations transactionally, backed by `plugin_migrations`. */
export function runPluginMigrations(ext: {name: string; migrations?: PluginMigration[]}) {
 const list = [...(ext.migrations || [])].sort((a, b) => a.version - b.version);
 if (!list.length) return 0;
 const applied = new Set((db.prepare('SELECT version FROM plugin_migrations WHERE plugin=?').all(ext.name) as any[]).map(r => Number(r.version)));
 let count = 0;
 for (const m of list) {
  const ver = Number(m.version);
  if (!Number.isInteger(ver) || ver <= 0) throw new Error(`插件 ${ext.name} 迁移版本号无效：${m.version}`);
  if (applied.has(ver)) continue;
  const syncOnly = `插件 ${ext.name} 迁移 ${ver} 必须同步执行`;
  if (isAsyncFunction(m.up)) throw new Error(syncOnly);
  db.exec('BEGIN IMMEDIATE');
  try {
   const result: unknown = m.up(db);
   if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw new Error(syncOnly);
   }
   db.prepare('INSERT INTO plugin_migrations(plugin,version,name,applied_at) VALUES(?,?,?,?)').run(ext.name, ver, m.name || null, now());
   db.exec('COMMIT');
   count++;
  } catch (err) {
   try { db.exec('ROLLBACK'); } catch {}
   throw err;
  }
 }
 return count;
}

export function register(loaded: LoadedExtension) {
 checkNames(loaded);
 runPluginMigrations(loaded);
 rememberDataDirs(loaded.name, loaded.dataDirs || []);
 registerCapabilities(loaded);
 extensions.push(loaded);
 for (const [id, tool] of Object.entries(loaded.tools || {})) { tools.set(id, {ext: loaded, tool}); for (const a of tool.aliases || []) tools.set(a, {ext: loaded, tool, alias: true}); }
 for (const [id, m] of Object.entries(loaded.mcpTools || {})) mcpTools.set(id, m);
 for (const [id, c] of Object.entries(loaded.connectors || {})) extraConnectors.push({id, scenes: c.scenes || ['private'], order: c.order});
}
export function unregister(e: LoadedExtension) {
 const i = extensions.indexOf(e);
 if (i < 0) return;
 extensions.splice(i, 1);
 for (const [id, x] of [...tools]) if (x.ext === e) tools.delete(id);
 for (const id of Object.keys(e.mcpTools || {})) mcpTools.delete(id);
 for (const id of Object.keys(e.connectors || {})) { const k = extraConnectors.findIndex(c => c.id === id); if (k >= 0) extraConnectors.splice(k, 1); }
 unregisterCapabilities(e);
}
