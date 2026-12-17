// What an extension is: the HeraldExtension interface and the types of its tools, routes, settings, connectors and
// prompt hooks (docs/en/extensions.md). Part of the extensions facade (extensions.ts).
import {type FastifyInstance} from 'fastify';
import {taskAudience, type Audience} from './access/who.ts';
import {cliRedact, cliUserInfo, cliUserPatch, dataDirs, friendFields, guestBase, guestRoutes, taskFolders} from './extension-hooks.ts';
import {extensions, mcpTools, tools} from './extension-loader.ts';
import {hookLimits} from './extension-start.ts';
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
 container?: (task: any, executor: string) => {mounts?: [host: string, target: string, mode?: 'ro' | 'rw'][], env?: Record<string, string>, path?: string[]} | undefined;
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
