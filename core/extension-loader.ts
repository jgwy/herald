// Finding, loading and registering extensions (loadExtensions, readExtension, checkNames, swapExtension for installs and
// rollbacks); the registry the lookups read. Part of the extensions facade (extensions.ts).
import {capabilitiesOwner, dropCapabilitiesOf} from './access/policy.ts';
import {requireCompatible} from './version.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {channelOf} from './channel.ts';
import {basename, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {extraConnectors} from './store.ts';
import {profile} from './profile.mjs';
import {fingerprint, installedExtensions, rememberDataDirs, saveInstalled, versionDir} from './ext-store.ts';
import {connectorOf, friendOpOf, ownerActionOf, sectionOf, uploadTargetOf} from './extension-hooks.ts';
import {CORE_CONNECTORS, type ExtensionTool, type HeraldExtension, type LoadedExtension, type McpTool} from './extension-types.ts';
export const extensions: LoadedExtension[] = [];
export const tools = new Map<string, {ext: LoadedExtension, tool: ExtensionTool, alias?: boolean}>();
export const mcpTools = new Map<string, McpTool>();
export const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

// Names the core already uses, as broker /tool names, herald-tool actions or MCP tools.
export const RESERVED = new Set(['lark', 'git', 'gitlab', 'github', 'ops', 'guide', 'knowledge-search', 'knowledge-read', 'history', 'company', 'inbox',
 'skills', 'knowledge', 'request', 'send', 'schedule', 'question', 'help', 'bash', 'view_image', 'company_context', 'read_guide', 'recall', 'task_history',
 'list_skills', 'send_message', 'schedule_wake', 'remember', 'request_work', 'herald_ops', 'git_remote', 'owner_config', 'usage', 'read_skill', 'web_search', 'web_fetch']);
const CORE_ACTIONS = new Set(['member_work', 'rule_add', 'rule_remove', 'list', 'approve', 'pending', 'task', 'answer', 'friend', 'executor', 'extension', 'secret', 'op', 'grant', 'settings', 'wakes']);

// A self-installed extension that takes the service down with it is turned off after this many starts in a row.
const MAX_BOOTS = 5;
export const BOOT_OK_MS = 60000;
/** Extensions Herald installed on itself with the owner's approval (core/broker/install.ts): only the exact files he approved. */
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
/** Folders to load: every folder in $HERALD_EXTENSIONS (explicit), then extensions/* (filtered by profile.extensions when
 *  it is a list), then the self-installed ones. */
function folders(): {dir: string, explicit: boolean}[] {
 const wanted: string[] | null = Array.isArray(profile.extensions) ? profile.extensions.map(String) : null, base = resolve('extensions');
 const local = existsSync(base) ? readdirSync(base, {withFileTypes: true}).filter(d => d.isDirectory() && !/^[._]/.test(d.name) && (!wanted || wanted.includes(d.name)))
  .map(d => ({dir: join(base, d.name), explicit: !!wanted})) : [];
 const env = String(process.env.HERALD_EXTENSIONS || '').split(/[,:]/).map(s => s.trim()).filter(Boolean).map(d => ({dir: resolve(d), explicit: true}));
 const installed = selfInstalled().map(dir => ({dir, explicit: true}));
 const seen = new Set<string>();
 return [...env, ...local, ...installed].filter(f => !seen.has(f.dir) && !!seen.add(f.dir) && existsSync(join(f.dir, 'index.ts')));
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
 capabilitiesOwner(basename(dir));
 let ext: HeraldExtension;
 try { ext = (await import(pathToFileURL(join(dir, 'index.ts')).href)).default; } finally { capabilitiesOwner(''); }
 if (!ext || typeof ext !== 'object') throw new Error('index.ts 没有 default export 一个 HeraldExtension');
 // The folder name is the extension's name everywhere (web components are matched by folder).
 const name = basename(dir);
 if (ext.name && ext.name !== name) throw new Error(`name（${ext.name}）要和文件夹名 ${name} 一致`);
 return Object.assign(ext, {name, dir, manifest});
}

/** Throws when any of its names is taken. `replacing`: names held by this extension count as free. */
export function checkNames(ext: LoadedExtension, replacing?: LoadedExtension) {
 if (extensions.some(e => e.name === ext.name && e !== replacing)) throw new Error(`扩展重名：${ext.name}`);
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
 for (const a of Object.keys(ext.ownerActions || {})) if (CORE_ACTIONS.has(a) || (ownerActionOf(a) && !replacing?.ownerActions?.[a])) throw new Error(`owner_config action 不可用：${a}`);
 for (const c of Object.keys(ext.connectors || {})) if (CORE_CONNECTORS.includes(c) || channelOf(c) || (connectorOf(c) && !replacing?.connectors?.[c])) throw new Error(`连接名不可用：${c}`);
 // The new namespaces too: a name the core handles itself would make the policy check read the extension's flag while
 // the core runs its own operation (e.g. friend op=approve marked memberValue).
 for (const o of Object.keys(ext.friendOps || {})) if (CORE_FRIEND_OPS.includes(o) || (friendOpOf(o) && !replacing?.friendOps?.[o])) throw new Error(`friend op 不可用：${o}`);
 for (const [kind, core] of Object.entries(CORE_SECTIONS) as [keyof typeof CORE_SECTIONS, string[]][]) {
  for (const s of Object.keys(ext.sections?.[kind] || {})) if (core.includes(s) || (sectionOf(kind, s) && !(replacing?.sections?.[kind] as any)?.[s])) throw new Error(`分区名不可用：${kind}.${s}`);
 }
 for (const u of Object.keys(ext.uploadTargets || {})) if (!/^[a-z][a-z0-9-]{0,30}$/.test(u) || UPLOAD_QUERY.includes(u) || (uploadTargetOf(u) && !replacing?.uploadTargets?.[u])) throw new Error(`上传目标名不可用：${u}`);
}
/** Names the core keeps for itself in the namespaces extensions extend. */
export const CORE_FRIEND_OPS = ['list', 'approve', 'revoke', 'role', 'daily', 'rename', 'link'];
const CORE_SECTIONS = {context: ['spaces', 'documents', 'tasks', 'messages'], history: ['checkpoints', 'operations'],
 ops: ['help', 'health', 'tasks', 'task', 'events', 'logs', 'sql']};
const UPLOAD_QUERY = ['path', 'offset', 'total'];

function register(loaded: LoadedExtension) {
 checkNames(loaded);
 rememberDataDirs(loaded.name, loaded.dataDirs || []);
 extensions.push(loaded);
 for (const [id, tool] of Object.entries(loaded.tools || {})) { tools.set(id, {ext: loaded, tool}); for (const a of tool.aliases || []) tools.set(a, {ext: loaded, tool, alias: true}); }
 for (const [id, m] of Object.entries(loaded.mcpTools || {})) mcpTools.set(id, m);
 for (const [id, c] of Object.entries(loaded.connectors || {})) extraConnectors.push({id, scenes: c.scenes || ['private'], order: c.order});
}
export function unregister(e: LoadedExtension) {
 const i = extensions.indexOf(e);
 if (i >= 0) extensions.splice(i, 1);
 for (const [id, x] of [...tools]) if (x.ext === e) tools.delete(id);
 for (const id of Object.keys(e.mcpTools || {})) mcpTools.delete(id);
 for (const id of Object.keys(e.connectors || {})) { const k = extraConnectors.findIndex(c => c.id === id); if (k >= 0) extraConnectors.splice(k, 1); }
 dropCapabilitiesOf(e.name);
}
/** Why an extension can't be loaded or unloaded in a running service (routes can't be added or removed), or ''. */
export function needsRestart(e: LoadedExtension, unloading: boolean) {
 const routes = (['routes', 'brokerRoutes', 'cliRoutes', 'hooks'] as const).filter(k => e[k]);
 if (routes.length) return `它有 ${routes.join('、')}，HTTP 路由要重启才能增减`;
 if (unloading && e.start && !e.stop) return '它有 start 没有 stop，运行中的后台工作停不下来';
 return '';
}
/** Swaps an extension in a running service. `next` null: only unload. Returns why a restart is needed, or '' when done.
 *  When the new one fails to start, the old one is put back and started again. */
export async function swapExtension(name: string, next: LoadedExtension | null): Promise<string> {
 const old = extensions.find(e => e.name === name) || null;
 const why = (old && needsRestart(old, true)) || (next && needsRestart(next, false)) || '';
 if (next) checkNames(next, old || undefined);
 if (why) return why;
 if (old) { await old.stop?.(); unregister(old); }
 if (!next) return '';
 try {
  register(next);
  await next.start?.();
 } catch (e: any) {
  try { await next.stop?.(); } catch {}
  unregister(next);
  if (old) { register(old); try { await old.start?.(); } catch (x: any) { console.error(`[extension ${name}] start`, String(x?.message || x).slice(0, 400)); } }
  throw Object.assign(new Error(`新版本没能启动${old ? '，已恢复旧版本' : ''}：${String(e?.message || e).slice(0, 300)}`), {statusCode: 500});
 }
 return '';
}
