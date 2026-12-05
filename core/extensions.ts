// Extensions: deployment-specific capabilities kept out of the core (docs/en/extensions.md). Each one is a folder
// extensions/<name>/ whose index.ts default-exports a HeraldExtension; the core asks this registry at the points
// where an extension may plug in. Nothing here runs an extension's code at import time: main.ts calls
// loadExtensions() once at startup, and every lookup below is made when it is needed.
import {mountIsolated, onPluginFailed} from './isolate.ts';
import {capabilitiesOwner, dropCapabilitiesOf} from './access/policy.ts';
import {requireCompatible} from './version.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {channelOf} from './channel.ts';
import {basename, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import type {FastifyInstance} from 'fastify';
import {extraConnectors} from './store.ts';
import {profile, configDir, utcLabel} from './profile.mjs';
import {taskAudience, type Audience} from './access/who.ts';
import {fingerprint, installedExtensions, rememberDataDirs, savedDataDirs, saveInstalled, versionDir} from './ext-store.ts';

export type {Audience};
export {taskAudience};
/** A broker caller: the worker token row plus its task (`w.task` is the tasks row, `w.task_id`, `w.space_id`). */
export type Worker = {task_id: string, space_id: string, task: any, [k: string]: any};
/** What prompt hooks see; the same object the rules (worker/policy.mjs) are built from. */
/** memberValues: for a main-company member (memberConfig), the owner_config parts they may change, as words. */
export type PromptTask = {space: string, mode: string, executor: string, audience: Audience, ownerControl: boolean, memberConfig?: boolean, memberValues?: string, chat: any};
export type Setting = {desc: string, check: (v: any) => any, get: () => any, set: (v: any) => void};
export type ExtensionTool = {
 description: string;
 /** JSON Schema of the arguments. The key `tool` is reserved (it carries the tool name to the broker). */
 inputSchema: object;
 /** Whose tasks see and may call it; default owner and member. Guest tasks (CLI friends) only when listed. */
 audience?: Audience[];
 /** True for a write: refused unless the task is approved work (the owner's, one he approved, or members' work he delegated, which a covering standing grant is charged for), and recorded so the same call is not run twice. */
 mutating?: (args: any) => boolean;
 /** The result is already an MCP CallToolResult ({content: [...]}, e.g. images) and is passed through as is. */
 mcpResult?: boolean;
 /** false: callable (herald-tool, MCP entries that forward to it) but not listed as an MCP tool of its own. */
 mcp?: boolean;
 /** Other names the same tool answers to (e.g. `herald-tool acme-tools`); never listed as MCP tools. */
 aliases?: string[];
 /** MCP list position: right after the tool with this name (core or extension); otherwise before web_search, in load order. */
 after?: string;
 /** Lines for `herald-tool help` (how to call it from the shell); '' keeps the tool out of the help's generic list. */
 help?: string;
 run: (w: Worker, args: any) => Promise<any>;
};
/** An MCP-only tool entry in front of extension tools: calls go to the broker as `forward` (with the same arguments), or, with
 * dispatch, as the tool named by the call's own `tool` argument (its schema may then have a `tool` property, e.g. an enum). */
export type McpTool = {description: string, inputSchema: object, audience?: Audience[], forward?: string, dispatch?: boolean, mcpResult?: boolean, after?: string};
export type BrokerContext = {worker: (req: any, allowCheckpoint?: boolean) => Worker};
export type CliContext = {cliUser: (req: any) => any, ownerOnly: (user: any) => void};
/** A card on a scene's 连接 page: its label, which scenes show it (kinds private/company/guest/shared or scene ids),
 *  where it sorts (first: before the core's cards; last: after everything) and its status ({configured, enabled,
 *  status: 'ok'|'needs_action'|'off', detail, required?, …}). */
export type ConnectorDef = {label: string, scenes?: string[] | 'all', order?: 'first' | 'last', status: (space: string) => any};
/** Card ids the core owns besides the channels' (channels are loaded first; their ids are taken too). */
export const CORE_CONNECTORS = ['gitlab', 'feishu_login'];
export interface HeraldExtension {
 name?: string;
 /** Loaded only when profile.extensions names it (or HERALD_EXTENSIONS points at it); for examples and optional add-ons. */
 optIn?: boolean;
 tools?: Record<string, ExtensionTool>;
 /** MCP-only entries (see McpTool), e.g. one `acme` entry in front of several shell-side tools. */
 mcpTools?: Record<string, McpTool>;
 /** Remote or local MCP servers this extension brings (same shape as config/mcp.json entries), for the tasks whose
  *  audience is listed (default: the owner only). Called for each task, so credentials can come from secret(); return
  *  nothing while unconfigured. A name already in config/mcp.json or used by another extension is skipped. */
 mcpServers?: (task: any) => ExtensionMcpServer[] | undefined;
 /** Web search backend for executors without a hosted one; the first extension that has one serves it. */
 webSearch?: (w: Worker, args: {query: string, num: number}) => Promise<any>;
 /** Dashboard API (18760, behind the dashboard login), broker (18761, task token), CLI API (/api/cli/*, CLI key). */
 routes?: (app: FastifyInstance) => void;
 brokerRoutes?: (app: FastifyInstance, ctx: BrokerContext) => void;
 /** Broker paths from brokerRoutes that guest (CLI friend) tasks may call; everything else stays fenced. */
 guestRoutes?: string[];
 cliRoutes?: (app: FastifyInstance, ctx: CliContext) => void;
 /** Inbound webhooks from outside services, mounted at /api/hooks/<name>/ (routes are relative: app.post('/', …) is
  *  /api/hooks/<name>). No dashboard login, no Origin check: the route verifies the caller itself (a signature). Every
  *  body arrives raw as a Buffer (req.body; an empty Buffer when none), so a signature can be checked over the exact bytes.
  *  Limits per extension: hookLimits.bodyLimit bytes (default 64 KB, at most 1 MB; 413 beyond) and
  *  hookLimits.perMinute requests (default 60, at most 600; 429 beyond). A task a hook creates uses hookOrigin (sdk.ts). */
 hooks?: (app: FastifyInstance) => void;
 hookLimits?: {bodyLimit?: number, perMinute?: number};
 /** Rewrites every chat message to anyone but the owner (to: the destination origin) before the outbound check, e.g. to
  *  put aliases in place of names that must not go out. Keep it to whole tokens: it also runs over code in messages. */
 outbound?: (text: string, to: any) => string;
 /** Rewrites a task's result or error before it goes back to a CLI user (user is the cli_users row). */
 cliRedact?: (user: any, text: string) => string;
 /** owner_config action=<name>, for tasks the owner started himself (checked before run). params: its owner_config
  *  arguments (JSON Schema properties, added to the tool's schema). memberValues: the numeric part a main-company member
  *  may change too (label for the prompts, allowed for the check). */
 ownerActions?: Record<string, OwnerAction>;
 /** owner_config action=friend op=<name> (e.g. a friend's own GPUs); memberValue: a main-company member may use it. */
 friendOps?: Record<string, FriendOp>;
 /** Columns of cli_users (the extension adds them) shown in owner_config friend op=list and the CLI admin user list. */
 friendFields?: string[];
 /** Sections of the read tools that come from this extension: company_context section=<name> (the owner's own scene),
  *  task_history section=<name>, herald_ops action=<name> (with its description), and a task's detail in herald_ops. */
 sections?: {
  context?: Record<string, {description: string, run: (w: Worker, args: any) => any}>,
  history?: Record<string, {description: string, run: (taskId: string, limit: number) => any}>,
  ops?: Record<string, {description: string, run: (args: any) => any}>,
  taskDetail?: (taskId: string) => Record<string, any> | undefined,
 };
 /** Where a CLI upload may go besides the user's workspace (?<name>=<id>, `herald put --<name> <id>`; the destination
  *  is an absolute path there). find: that target among the user's own, or throws (404); push: moves the file staged at
  *  rel (relative to the user's workspace) to dest and returns what the CLI shows as its path. hint: one line for the
  *  "file too big" answer. */
 uploadTargets?: Record<string, UploadTarget>;
 /** Extra fields in the CLI's /api/cli/me answer and in the admin user list (user is the cli_users row). */
 cliUserInfo?: (user: any) => Record<string, any>;
 /** The owner's CLI admin create/patch of a user: the cli_users columns this extension writes from the body (e.g. --gpu),
  *  and a few words for the event. role is the user's role after the change. */
 cliUserPatch?: (body: any, ctx: {role: string, roleChanged: boolean, isNew: boolean}) => {columns?: Record<string, any>, note?: string} | undefined;
 /** owner_config action=settings keys (same shape as desk.ts). */
 settings?: Record<string, Setting>;
 /** system: appended to a session's system prompt (keep it constant for a session); turn: to each message's prompt; guest: to the guest (CLI friend) system prompt.
  * privacy: bullet lines ("- …") added at the end of the system prompt's confidentiality section. guestBase: the whole guest
  * system prompt in place of the core one (an extension that serves CLI friends describes its offer; the first one wins).
  * cli: added to the head of a CLI friend's request (user is the cli_users row). cliBusy: what one of the user's requests
  * still in progress holds (e.g. "作业 123（训练）"), shown with it in that head. */
 prompt?: {system?: (task: PromptTask) => string | undefined, turn?: (task: PromptTask) => string | undefined, guest?: (task: PromptTask) => string | undefined,
  privacy?: (task: PromptTask) => string | undefined, guestBase?: (task: PromptTask) => string | undefined, cli?: (user: any) => string | undefined,
  cliBusy?: (taskId: string) => string | undefined};
 /** file is relative to the extension folder. label: the short name in the system prompt's guide index (default title);
  * after: list it there right after that guide (default at the end). */
 guides?: {id: string, title: string, file: string, ownerOnly?: boolean, label?: string, after?: string}[];
 container?: (task: any, provider: string) => {mounts?: [host: string, target: string, mode?: 'ro' | 'rw'][], env?: Record<string, string>, path?: string[]} | undefined;
 /** Folders a task may also read and attach files from, besides /workspace and /session: the container path (target,
  *  no trailing slash) and the host folder mounted there (the extension's container hook mounts it). */
 taskFolders?: (task: any) => {target: string, host: string}[];
 /** Data folders, relative to the data root, that the nightly archive and the encrypted export also carry. */
 dataDirs?: string[];
 /** Dashboard connector cards. scenes: space kinds ('private', 'company', 'guest', 'shared') or space ids; default ['private']. */
 connectors?: Record<string, ConnectorDef>;
 /** Extra data in /api/state (under state.extensions[name]) for the extension's web components. */
 state?: () => any;
 /** Extra lines for the chat command /状态. */
 status?: () => string[];
 /** Added to a (re)started task's continuity record (what it needs to resume: its cloud jobs, …). */
 continuity?: (task: any) => Record<string, any> | undefined;
 /** Lines for a task's memory episode (searchable by recall, e.g. "作业 123（running）"); a task with any is always remembered. */
 traces?: (task: any) => string[];
 /** Lines for the prompt of a harness taking a task over: everything the task left outside that must not be redone,
  *  complete and with errors (e.g. every cloud job). Without it the extension's traces are used. */
 takeover?: (task: any) => string[];
 /** A task's executor ended (result, failure or crash): release per-task resources. */
 taskEnd?: (taskId: string) => void | Promise<void>;
 /** Called once after the service started (background loops, timers). */
 start?: () => void | Promise<void>;
 /** Undoes start (timers, processes, connections). An extension with start but no stop can't be replaced while running. */
 stop?: () => void | Promise<void>;
}
export type ExtensionMcpServer = {name: string, url?: string, headers?: Record<string, string>, command?: string, args?: string[], env?: Record<string, string>, audience?: string[]};
/** Every extension's MCP servers for one task (before the audience filter). */
export function extensionMcpServers(task: any): (ExtensionMcpServer & {ext: string})[] {
 return extensions.flatMap(e => {
  try { return (e.mcpServers?.(task) || []).map(s => ({...s, ext: e.name})); }
  catch (err: any) { console.error('[mcpServers]', e.name, String(err?.message || err).slice(0, 200)); return []; }
 });
}
export type OwnerAction = {description: string, params?: Record<string, any>, memberValues?: {label: string, allowed: (body: any) => boolean},
 run: (w: Worker, body: any) => Promise<any>};
export type UploadTarget = {find: (user: any, id: string) => any, push: (user: any, target: any, rel: string, dest: string) => Promise<string>, hint?: string};
export type FriendOp = {description: string, params?: Record<string, any>, memberValue?: boolean, run: (w: Worker, body: any, user: any) => any};
export type LoadedExtension = HeraldExtension & {name: string, dir: string, manifest: {name: string, version: string, description: string, herald?: string, license?: string, cliTier?: 'friend' | 'owner'}};

export const extensions: LoadedExtension[] = [];
const tools = new Map<string, {ext: LoadedExtension, tool: ExtensionTool, alias?: boolean}>();
const mcpTools = new Map<string, McpTool>();
const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

// Names the core already uses, as broker /tool names, herald-tool actions or MCP tools.
const RESERVED = new Set(['lark', 'git', 'gitlab', 'github', 'ops', 'guide', 'knowledge-search', 'knowledge-read', 'history', 'company', 'inbox',
 'skills', 'knowledge', 'request', 'send', 'schedule', 'question', 'help', 'bash', 'view_image', 'company_context', 'read_guide', 'recall', 'task_history',
 'list_skills', 'send_message', 'schedule_wake', 'remember', 'request_work', 'herald_ops', 'git_remote', 'owner_config', 'usage', 'read_skill', 'web_search', 'web_fetch']);
const CORE_ACTIONS = new Set(['member_work', 'rule_add', 'rule_remove', 'list', 'approve', 'pending', 'task', 'answer', 'friend', 'executor', 'extension', 'secret', 'op', 'grant', 'settings', 'wakes']);

// A self-installed extension that takes the service down with it is turned off after this many starts in a row.
const MAX_BOOTS = 5;
const BOOT_OK_MS = 60000;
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
export const CORE_FRIEND_OPS = ['list', 'approve', 'revoke', 'role', 'daily'];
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
function unregister(e: LoadedExtension) {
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

const visible = (tool: {audience?: Audience[]}, a: Audience) => (tool.audience || ['owner', 'member']).includes(a);

/** Tool list for the MCP server (GET /tools): what this task may call, plus extension owner_config actions and the search flag. */
export function toolManifest(task: any) {
 const a = taskAudience(task);
 return {
  tools: [
   ...[...tools].filter(([, x]) => !x.alias && visible(x.tool, a)).map(([name, {tool}]) => ({name, description: tool.description, inputSchema: tool.inputSchema, ...(tool.mcpResult ? {mcpResult: true} : {}), ...(tool.mcp === false ? {mcp: false} : {}), ...(tool.after ? {after: tool.after} : {}), ...(tool.help !== undefined ? {help: tool.help} : {})})),
   ...[...mcpTools].filter(([, m]) => visible(m, a)).map(([name, m]) => ({name, description: m.description, inputSchema: m.inputSchema, ...(m.forward ? {forward: m.forward} : {}), ...(m.dispatch ? {dispatch: true} : {}), ...(m.mcpResult ? {mcpResult: true} : {}), ...(m.after ? {after: m.after} : {})})),
  ],
  // Same description for every non-guest task: the tool definitions are part of the prompt-cache prefix, and when the
  // owner's turns and others' (members, overheard rounds, distillation) saw different text, every switch between them in one
  // conversation rewrote the whole context at full price.
  // Calling the actions stays owner-only (owner-config refuses anyone else).
  ownerActions: a === 'guest' ? [] : ownerActionList(),
  friendOps: a === 'guest' ? [] : friendOpList(),
  sections: a === 'guest' ? {} : {context: sectionList('context'), history: sectionList('history'), ops: sectionList('ops')},
  webSearch: !!searchProvider(),
 };
}
/** An extension tool call: the tool and its arguments, or null for a core tool. Throws 403 when this task's audience may not use it. */
export function extensionCall(task: any, body: any) {
 const x = tools.get(String(body?.tool || ''));
 if (!x) return null;
 if (!visible(x.tool, taskAudience(task))) throw fail(`当前任务不能使用 ${body.tool} 工具`, 403);
 const {tool: _name, ...args} = body || {};
 return {name: String(body.tool), tool: x.tool, args, mutating: !!x.tool.mutating?.(args)};
}
export const toolNames = () => ({taken: [...RESERVED, ...tools.keys(), ...mcpTools.keys()]});
export const hasExtensionTool = (name: string) => tools.has(name);
/** Runs an extension tool from core code (e.g. the CLI pushing an upload into a friend's sandbox); throws 404 when no extension has it. */
export function runExtensionTool(name: string, w: Worker, args: any) { const x = tools.get(name); if (!x) throw fail(`没有 ${name} 工具（扩展未加载）`, 404); return x.tool.run(w, args); }
export const guestAllowed = (task: any, name: string) => { const x = tools.get(name); return !!x && visible(x.tool, taskAudience(task)); };
export const guestRoutes = () => new Set(extensions.flatMap(e => e.guestRoutes || []));

export const searchProvider = () => extensions.find(e => e.webSearch)?.webSearch || null;

export function ownerActionOf(name: string) { for (const e of extensions) { const a = e.ownerActions?.[name]; if (a) return a; } return null; }
export const ownerActionList = () => extensions.flatMap(e => Object.entries(e.ownerActions || {}).map(([name, a]) => ({name, description: a.description, params: a.params || {}})));
export function friendOpOf(name: string) { for (const e of extensions) { const o = e.friendOps?.[name]; if (o) return o; } return null; }
export const friendOpList = () => extensions.flatMap(e => Object.entries(e.friendOps || {}).map(([name, o]) => ({name, description: o.description, params: o.params || {}})));
export const friendFields = () => [...new Set(extensions.flatMap(e => e.friendFields || []))];
/** owner_config parts from extensions a main-company member may change: "limits 的数值", "friend op=gpus". */
export function memberValueLabels() {
 const actions = extensions.flatMap(e => Object.values(e.ownerActions || {}).flatMap(a => a.memberValues ? [a.memberValues.label] : []));
 const ops = extensions.flatMap(e => Object.entries(e.friendOps || {}).filter(([, o]) => o.memberValue).map(([name]) => name));
 return {actions, friendOps: ops};
}
export const memberValueAllowed = (body: any) => !!ownerActionOf(String(body?.action || ''))?.memberValues?.allowed(body);
/** The first extension section of that kind and name, or null. */
export function sectionOf<K extends 'context' | 'history' | 'ops'>(kind: K, name: string): NonNullable<NonNullable<HeraldExtension['sections']>[K]>[string] | null {
 for (const e of extensions) { const s = (e.sections?.[kind] as any)?.[name]; if (s) return s; }
 return null;
}
/** {name, description} of each extension section of that kind, for the tool schemas and herald_ops help. */
export const sectionList = (kind: 'context' | 'history' | 'ops') => extensions.flatMap(e => Object.entries(e.sections?.[kind] || {}).map(([name, s]) => ({name, description: s.description})));
export const opsSectionList = () => sectionList('ops');
/** Extension details of a task for herald_ops action=task (e.g. its jobs). */
export const taskDetails = (taskId: string) => Object.assign({}, ...extensions.map(e => { try { return e.sections?.taskDetail?.(taskId) || {}; } catch { return {}; } }));
export function uploadTargetOf(name: string) { for (const e of extensions) { const u = e.uploadTargets?.[name]; if (u) return {name, ...u}; } return null; }
export const uploadTargetNames = () => extensions.flatMap(e => Object.keys(e.uploadTargets || {}));
/** Extension fields for a CLI user (me, admin list). */
export const cliUserInfo = (user: any) => Object.assign({}, ...extensions.map(e => { try { return e.cliUserInfo?.(user) || {}; } catch { return {}; } }));
/** Columns an owner admin create/patch writes for the extensions, and their words for the event. */
export function cliUserPatch(body: any, ctx: {role: string, roleChanged: boolean, isNew: boolean}) {
 const parts = extensions.map(e => e.cliUserPatch?.(body, ctx)).filter(Boolean) as {columns?: Record<string, any>, note?: string}[];
 return {columns: Object.assign({}, ...parts.map(p => p.columns || {})), notes: parts.flatMap(p => p.note ? [p.note] : [])};
}
/** What a CLI request in progress holds, from the extensions (joined with "；"). */
export const cliBusyText = (taskId: string) => extensions.map(e => { try { return e.prompt?.cliBusy?.(taskId); } catch { return undefined; } }).filter(Boolean).join('；');
export const uploadTargetHints = () => extensions.flatMap(e => Object.values(e.uploadTargets || {}).flatMap(u => u.hint ? [u.hint] : []));

export const extensionSettings = (): Record<string, Setting> => Object.assign({}, ...extensions.map(e => e.settings || {}));

/** Extension prompt text for a task, from each hook that returns any. */
export function promptText(kind: 'system' | 'turn' | 'guest' | 'privacy', task: PromptTask) {
 return extensions.map(e => { try { return e.prompt?.[kind]?.(task); } catch (err: any) { console.error(`[extension ${e.name}] prompt`, String(err?.message || err).slice(0, 200)); return undefined; } })
  .filter(Boolean).join(kind === 'privacy' ? '\n' : '\n\n');
}
/** The guest system prompt an extension supplies in place of the core one (the first that returns any), else ''. */
export function guestBase(task: PromptTask) { for (const e of extensions) { try { const t = e.prompt?.guestBase?.(task); if (t) return t; } catch (err: any) { console.error(`[extension ${e.name}] prompt`, String(err?.message || err).slice(0, 200)); } } return ''; }
/** What extensions add to the head of a CLI friend's request. */
export function cliPrompt(user: any) { return extensions.map(e => { try { return e.prompt?.cli?.(user); } catch { return undefined; } }).filter(Boolean).join(''); }
/** config/persona.md: the deployment's own words appended to every (non-guest) system prompt. */
export function persona() { try { return readFileSync(join(configDir, 'persona.md'), 'utf8').trim(); } catch { return ''; } }

export const extensionGuides = () => extensions.flatMap(e => (e.guides || []).map(g => ({...g, file: resolve(e.dir, g.file)})));

/** Skill folders shipped by extensions: extensions/<name>/skills/<skill>/SKILL.md. */
export function extensionSkills() {
 return extensions.flatMap(e => { const d = join(e.dir, 'skills'); return existsSync(d) ? readdirSync(d, {withFileTypes: true}).filter(x => x.isDirectory() && existsSync(join(d, x.name, 'SKILL.md'))).map(x => ({id: x.name, dir: join(d, x.name), ext: e.name})) : []; });
}

/** The extensions' extra task folders (taskFolders hooks). */
export function taskFolders(task: any) {
 const out: {target: string, host: string}[] = [];
 for (const e of extensions) {
  try { out.push(...(e.taskFolders?.(task) || [])); } catch (err: any) { console.error(`[extension ${e.name}] taskFolders`, String(err?.message || err).slice(0, 200)); }
 }
 return out;
}
/** The extensions' data folders for the archive and the export (relative to the data root). */
export function dataDirs() {
 return savedDataDirs().dirs;
}

/** Extra container mounts, environment and PATH entries for a task. */
export function containerExtras(task: any, provider: string) {
 const out = {mounts: [] as [string, string, string][], env: {} as Record<string, string>, path: [] as string[]};
 for (const e of extensions) {
  // A throwing hook must not stop every task's container from starting: that extension's mounts are skipped.
  let c: any;
  try { c = e.container?.(task, provider); } catch (err: any) { console.error(`[extension ${e.name}] container hook:`, String(err?.message || err).slice(0, 200)); continue; }
  if (!c) continue;
  for (const [host, target, mode] of c.mounts || []) out.mounts.push([host, target, mode || 'ro']);
  Object.assign(out.env, c.env || {}); out.path.push(...(c.path || []));
 }
 return out;
}

/** A connection card's definition, from an extension or a harness (harness cards register through registerConnectors). */
const otherConnectors = new Map<string, ConnectorDef>();
export function registerConnectors(defs: Record<string, ConnectorDef>) { for (const [id, c] of Object.entries(defs)) { if (connectorOf(id) || CORE_CONNECTORS.includes(id) || channelOf(id)) throw new Error(`连接名不可用：${id}`); otherConnectors.set(id, c); extraConnectors.push({id, scenes: c.scenes || ['private'], order: c.order}); } }
export const connectorOf = (id: string): ConnectorDef | null => { for (const e of extensions) if (e.connectors?.[id]) return e.connectors[id]; return otherConnectors.get(id) || null; };
export function extensionState() {
 if (!extensions.length) return undefined;
 return Object.fromEntries(extensions.map(e => { try { return [e.name, e.state ? e.state() : null]; } catch { return [e.name, null]; } }));
}
export function statusLines() { return extensions.flatMap(e => { try { return e.status?.() || []; } catch { return []; } }); }
export function continuityExtras(task: any) { return Object.assign({}, ...extensions.map(e => { try { return e.continuity?.(task) || {}; } catch { return {}; } })); }
/** What extensions list for a harness taking the task over (their takeover lines, else their traces). */
export function takeoverLines(task: any): string[] {
 return extensions.flatMap(e => { try { return (e.takeover || e.traces)?.(task) || []; } catch { return []; } });
}
export function extensionTraces(task: any): string[] { return extensions.flatMap(e => { try { return e.traces?.(task) || []; } catch { return []; } }); }
export function taskEnded(taskId: string) { for (const e of extensions) { try { void Promise.resolve(e.taskEnd?.(taskId)).catch(() => {}); } catch {} } }

export function outboundRewrite(text: string, to: any) { for (const e of extensions) { try { if (e.outbound) text = e.outbound(text, to); } catch (err: any) { console.error('[outbound]', e.name, String(err?.message || err).slice(0, 200)); } } return text; }
export function cliRedact(user: any, text: string) { for (const e of extensions) { try { if (e.cliRedact) text = e.cliRedact(user, text); } catch {} } return text; }
// Each extension's routes in a scope of their own (core/isolate.ts): a clash or a throwing route function marks only that
// extension failed (its routes answer 503) and unloads it; the service and the other extensions keep running.
onPluginFailed(label => {
 if (!label.startsWith('extension ')) return;
 const e = extensions.find(x => x.name === label.slice('extension '.length));
 if (e) unregister(e);
});
export function mountRoutes(app: FastifyInstance) { for (const e of extensions) if (e.routes) mountIsolated(app, `extension ${e.name}`, s => e.routes!(s)); }
export function mountBrokerRoutes(app: FastifyInstance, ctx: BrokerContext) { for (const e of extensions) if (e.brokerRoutes) mountIsolated(app, `extension ${e.name}`, s => e.brokerRoutes!(s, ctx)); }

/** Where an extension's hooks live. */
export const HOOK_PREFIX = '/api/hooks/';
const HOOK_BODY_DEFAULT = 64 * 1024;
const HOOK_BODY_MIN = 1024;
const HOOK_BODY_MAX = 1024 * 1024;
const HOOK_PER_MINUTE_DEFAULT = 60;
const HOOK_PER_MINUTE_MAX = 600;
const MINUTE_MS = 60000;

function clamp(value: any, min: number, max: number, fallback: number) {
 if (value === null || value === undefined) return fallback;
 const n = Number(value);
 if (!Number.isFinite(n)) return fallback;
 return Math.min(max, Math.max(min, Math.floor(n)));
}

/** The limits an extension's hooks run under. */
export function hookLimits(e: HeraldExtension) {
 const bodyLimit = clamp(e.hookLimits?.bodyLimit, HOOK_BODY_MIN, HOOK_BODY_MAX, HOOK_BODY_DEFAULT);
 const perMinute = clamp(e.hookLimits?.perMinute, 1, HOOK_PER_MINUTE_MAX, HOOK_PER_MINUTE_DEFAULT);
 return {bodyLimit, perMinute};
}

/** Each extension's hooks in a scope of their own: raw bodies, its own body and rate limits, prefix /api/hooks/<name>. */
export function mountHooks(app: FastifyInstance) {
 for (const e of extensions) {
  if (!e.hooks) continue;
  const {bodyLimit, perMinute} = hookLimits(e);
  // In its own isolated scope like every plug-in route (core/isolate.ts): a hooks() that throws fails only this extension.
  mountIsolated(app, `extension ${e.name}`, scope => {
   // Raw bytes for every content type: the extension verifies a signature over exactly what was sent.
   scope.removeAllContentTypeParsers();
   scope.addContentTypeParser('*', {parseAs: 'buffer', bodyLimit}, (_req, body, done) => done(null, body));
   // One fixed one-minute window per extension: a webhook sender may use many addresses, so a per-extension budget
   // is what protects the service (the global per-IP limit does not count hooks).
   let minute = 0;
   let count = 0;
   scope.addHook('onRequest', async (_req, reply) => {
    const current = Math.floor(Date.now() / MINUTE_MS);
    if (current !== minute) {
     minute = current;
     count = 0;
    }
    count += 1;
    if (count <= perMinute) return;
    const retryAfter = 60 - Math.floor(Date.now() / 1000) % 60;
    return reply.code(429).header('retry-after', String(retryAfter)).send({error: '请求过于频繁'});
   });
   scope.addHook('preHandler', async req => {
    if (req.body === undefined || req.body === null) (req as any).body = Buffer.alloc(0);
   });
   e.hooks!(scope);
  }, {prefix: HOOK_PREFIX + e.name});
 }
}
export function mountCliRoutes(app: FastifyInstance, ctx: CliContext) { for (const e of extensions) if (e.cliRoutes) mountIsolated(app, `extension ${e.name}`, s => e.cliRoutes!(s, ctx)); }
export async function startExtensions() {
 // Up for a minute with them running: the crash counter of the self-installed ones starts over.
 setTimeout(() => {
  const list = installedExtensions();
  if (!Object.values(list).some(x => x.boots)) return;
  for (const x of Object.values(list)) x.boots = 0;
  saveInstalled(list);
 }, BOOT_OK_MS).unref();
 for (const e of extensions) { try { await e.start?.(); } catch (err: any) { console.error(`[extension ${e.name}] start`, String(err?.message || err).slice(0, 400)); } }
}

/** Public executable. Its update source is fixed when the deployment serves it. */
export function cliText(server = String(profile.publicUrl || '')) {
 return readFileSync(resolve('channels/cli/herald.mjs'), 'utf8')
  .replace("const RELEASE_SERVER = 'http://127.0.0.1:18760';", () => 'const RELEASE_SERVER = ' + JSON.stringify(server || 'http://127.0.0.1:18760') + ';')
  .replace("const RELEASE_ZONE = 'UTC+8';", () => 'const RELEASE_ZONE = ' + JSON.stringify(utcLabel()) + ';');
}

/** Source for one authenticated invocation. Unclassified extension clients default to owner-only. */
export function cliScripts(tier: string): string[] {
 if (tier !== 'owner' && tier !== 'friend') return [];
 const scripts: string[] = [];
 for (const e of extensions) {
  const files = [];
  if (tier === 'owner' || e.manifest.cliTier === 'friend') files.push('cli.mjs');
  if (tier === 'owner') files.push('cli.owner.mjs');
  for (const file of files) {
   const path = join(e.dir, file);
   if (existsSync(path)) scripts.push(readFileSync(path, 'utf8'));
  }
 }
 return scripts;
}
