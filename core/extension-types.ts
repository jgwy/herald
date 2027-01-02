// What an extension is: the HeraldExtension interface and the types of its tools, routes, settings, connectors and
// prompt hooks (docs/en/extensions.md). Part of the extensions facade (extensions.ts).
import type {FastifyInstance, FastifyRequest, FastifyReply} from 'fastify';
import type {DatabaseSync} from 'node:sqlite';
import type {Actor, ActorRole} from './auth/guard.ts';
import type {Channel} from './channel.ts';
import type {Inbound} from './conversation/collab.ts';
import type {Audience} from './access/who.ts';
export type {Audience};
/** A broker caller: the worker token row plus its task (`w.task` is the tasks row, `w.task_id`, `w.space_id`). */
export type Worker = {locale?: import('./i18n/shared.ts').Locale, team?: import('./team/context.ts').TeamContext, task_id: string, space_id: string, task: any, [k: string]: any};
/** Only directories visible to this run are populated. Group conversations have no personal directory. */
export type SkillTask = Readonly<import('./team/context.ts').TeamContext & {
 id: string; space_id: string; mode: string; userSkillDir: string | null; spaceSkillDir: string | null;
}>;
/** What prompt hooks see; the same object the rules (worker/policy.mjs) are built from. */
/** memberValues: for a primary workspace member (memberConfig), the owner_config parts they may change, as words. */
export type PromptTask = {locale?: import('./i18n/shared.ts').Locale, replyLocale?: import('./i18n/shared.ts').Locale, team?: import('./team/context.ts').TeamContext, requestSource?: import('./access/authority.ts').RequestSource, authority?: import('./access/authority.ts').TaskAuthority, space: string, mode: string, executor: string, audience: Audience, ownerControl: boolean, ownerApproved?: boolean, memberConfig?: boolean, memberValues?: string, chat: any};
export type Setting = {desc: string, check: (v: any) => any, get: () => any, set: (v: any) => void};
export type ExtensionTool = {
 /** Limit this tool to running webhook tasks issued by this extension. Bind the action to the stored event in run(). */
 hookOnly?: true;
 description: string;
 /** JSON Schema of the arguments. The key `tool` is reserved (it carries the tool name to the broker). */
 inputSchema: object;
 /** Whose tasks see and may call it; default owner and member. Guest tasks (CLI members) only when listed. */
 audience?: Audience[];
 /** True for a write: refused unless the task is approved work (the owner's, one he approved, or members' work he delegated, which a covering standing grant is charged for), and recorded so the same call is not run twice. */
 mutating?: (args: any) => boolean;
 /** Optional identity for equivalent writes. Keep the acting identity, scope and all effect-changing arguments. */
 operationArgs?: (args: any, task: any) => Record<string, unknown>;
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
export type BrokerContext = {worker: (req: any, opts?: boolean | {allowCheckpoint?: boolean; fresh?: boolean}) => Worker};
export type CliContext = {cliUser: (req: any) => any, ownerOnly: (user: any) => void};
/** A card on a scene's 连接 page: its label, which scenes show it (kinds private/company/guest/shared or scene ids),
 *  where it sorts (first: before the core's cards; last: after everything) and its status ({configured, enabled,
 *  status: 'ok'|'needs_action'|'off', detail, required?, …}). */
export type ConnectorDef = {label: string, scenes?: string[] | 'all', order?: 'first' | 'last', status: (space: string) => any};
/** Card ids the core owns besides the channels' (channels are loaded first; their ids are taken too). */
export const CORE_CONNECTORS = ['gitlab', 'feishu_login'];
/** SQLite migrations must finish synchronously inside the host transaction. */
export type PluginMigration = {version: number; name?: string; up: (db: DatabaseSync) => void};
/** A verified identity at one provider. Use an immutable issuer-scoped id, never a display name. */
export type ExternalIdentity = {subject: string; tenant?: string};
export type AuthProviderContext = {
 db: DatabaseSync;
 event: typeof import('./store.ts').event;
 now: () => string;
 authenticated: (req: FastifyRequest) => boolean;
 /** Issue a local session after the provider verified this explicit local account. */
 startSession: (reply: FastifyReply, userId: string) => void;
 /** Owner-only POST operations. A binding cannot be reassigned without first removing it. */
 bindIdentity: (req: FastifyRequest, identity: ExternalIdentity, userId: string) => void;
 unbindIdentity: (req: FastifyRequest, identity: ExternalIdentity) => void;
 /** After verifying the upstream response, sign in an active, previously bound user. */
 startIdentitySession: (reply: FastifyReply, identity: ExternalIdentity) => void;
 /** Test the verified identity in this provider's namespace. Disabled accounts remain bound. */
 identityBound: (identity: ExternalIdentity) => boolean;
 /** Stage an upstream-verified, unbound identity and redirect to / for explicit confirmation. */
 prepareIdentityClaim: (reply: FastifyReply, identity: ExternalIdentity) => void;
 /** POST only. Verify the upstream identity first. Requires deployment opt-in and the original setup token. */
 claimInitialOwner: (reply: FastifyReply, setupToken: string, identity: ExternalIdentity) => void;
 /** POST only. The administrator-issued invitation fixes provider, tenant, role and spaces. */
 acceptInvitation: (reply: FastifyReply, token: string, identity: ExternalIdentity) => void;
};
/** A pluggable authentication provider (SSO, OIDC, Feishu OAuth, SAML, etc.). */
export type AuthProvider = {
 id: string;
 label: string;
 enabled: () => boolean;
 startUrl: string;
 routes: (app: FastifyInstance, ctx: AuthProviderContext) => void;
 /** @deprecated The host mounts routes only. Verify upstream credentials inside those routes. */
 authenticate?: (req: any) => any;
};
export type AuthorizationResource = {
 team?: import('./team/context.ts').TeamContext;
 roles?: ActorRole[]; spaceId?: string; taskId?: string; mode?: string;
 tool?: string; action?: string; operation?: string; targetSpace?: string;
};
export type InboundContext = {
 channel: Channel; configSpace: string; space: string; origin: Record<string, any>;
 isOwner: boolean; row: Record<string, any>; repliedTo?: Record<string, any> | null; implicit: boolean;
};
export type InboundResult = false | null | void | {drop: true} | {reply: string} | {text: string} | {m: Inbound};
/** A slash command registered by an extension for inbound chat messages. */
export type ChatCommand = {
 description?: string;
 ownerOnly?: boolean;
 run: (arg: string, ctx: {space: string; origin: Record<string, any>; sessionBase: string; command: string; isOwner: boolean; m?: Inbound}) => Promise<string | null | void> | string | null | void;
};
export type ExtensionManifest = {schemaVersion?: string, name: string, version: string, description: string, herald?: string, assets?: readonly string[], requiresSdk?: readonly import('./version.ts').SdkFeature[], license?: string, cliTier?: 'friend' | 'owner'};
/** One activation of an extension. The signal aborts before stop, including on a hot swap. */
export type ExtensionContext = Readonly<{name: string; dir: string; manifest: Readonly<ExtensionManifest>; signal: AbortSignal}>;
/** A recurring timer managed by the kernel lifecycle (started in startExtensions, cleared in stopExtensions). */
export type PluginSchedule = {id: string; intervalMs?: number; hour?: number; run: (ctx: ExtensionContext) => Promise<void> | void};
/** A structured event broadcast from the kernel to subscribed plugins. */
export type CoreEvent = {type: string; data?: any; ts?: string; spaceId?: string | null; taskId?: string | null};
export type TaskStatus = 'awaiting_approval' | 'queued' | 'running' | 'scheduled' | 'blocked' | 'paused' | 'cancelled' | 'complete';
export type TaskEvent = {
 [S in TaskStatus]: Readonly<{
  type: S extends 'complete' ? 'task.completed' : `task.${S}`;
  ts: string; taskId: string; spaceId: string; team: import('./team/context.ts').TeamContext;
  data: Readonly<{id: string; status: S; executor: string | null; role: string | null; profileId: string | null}>;
 }>
}[TaskStatus];
/** Optional metadata describing a custom task role registered by a plugin. */
export type TaskRoleMeta = {label?: string; description?: string; defaultEffort?: string; [k: string]: any};
/** Only the previous execution's routing facts are needed to estimate its prompt cache lifetime. */
export type CacheTtlContext = Readonly<{
 spaceId?: string; sessionKey?: string; harness?: string; profileId?: string | null; providerId?: string | null;
 role?: string; model?: string; at?: string;
}>;
export type TaskRouteContext = Readonly<{
 team: import('./team/context.ts').TeamContext;
 builtinRole: string; sessionKey: string; previous: CacheTtlContext | null; cacheWarm: boolean;
}>;
export type TaskRoute = {role: string; tier?: string; reason?: string};
export interface HeraldExtension {
 /** Trusted worker routing, activated at boot only by scheduler.placementProvider. */
 workerPlacement?: import('./tasks/placement-provider.ts').WorkerPlacementProvider;
 locales?: import('./i18n/shared.ts').LocalePack;
 /** Channel-specific observers and addressed card forms, keyed by channel id. */
 channels?: Record<string, import('./channel.ts').ChannelHooks>;
 /** Optional APIs for other trusted plugins, addressed by this extension's name and versioned independently. */
 services?: Record<string, import('./sdk/services.ts').ExtensionService>;
 name?: string;
 /** Loaded only when profile.extensions names it (or HERALD_EXTENSIONS points at it); for examples and optional add-ons. */
 optIn?: boolean;
 /** Idempotent transactional SQLite migrations applied once per (plugin, version). */
 migrations?: PluginMigration[];
 /** Pluggable auth providers exposed through /api/auth/status and mounted on the dashboard server. */
 authProviders?: AuthProvider[];
 /** Expose a login UI without an auth provider, only while this extension is loaded. */
 loginUi?: boolean;
 /** Public instance avatar, including before sign-in. Return PNG, JPEG or WebP bytes up to 512 KiB. */
 publicAvatar?: () => Uint8Array | null | Promise<Uint8Array | null>;
 /** The synchronous authorization hook can veto a built-in capability, role.check or space.read/write.
  *  false rejects, null defers, true still requires built-in approval and all other plugins' consent. */
 capabilities?: Record<string, any>;
 authorize?: (actor: Actor, action: string, resource: AuthorizationResource) => boolean | null;
 /** Inbound message hooks and slash commands. */
 inbound?: {before?: (m: Inbound, ctx: InboundContext) => InboundResult | Promise<InboundResult>; commands?: Record<string, ChatCommand>};
 /** Additional outbound leak/policy checks (return human-readable reasons to hold the message). */
 outboundChecks?: (origin: any, body: string, ctx: {task: any; read: string[]}) => string[];
 /** Classify any built-in role. Returning null preserves the existing classification. */
 routeTask?: (task: any, origin: any, context: TaskRouteContext) => TaskRoute | null;
 /** Override the prompt cache lifetime in milliseconds. Zero disables reuse. Null defers. */
 cacheTtlMs?: (context: CacheTtlContext & {readonly defaultTtlMs: number}) => number | null | undefined;
 /** Custom harness selector hook called with available candidate harness IDs; return an ID or null to defer. */
 selectHarness?: (task: any, role: string, candidates: string[]) => string | null;
 /** Synchronous preference among eligible profiles in the chosen harness. Return an ID or defer. */
 selectExecutionProfile?: (task: any, context: import('./execution/profiles.ts').ExecutionSelection) => string | null;
 /** One redacted settlement per metered execution relay request, including failures. */
 onExecutionUsage?: (event: import('./protocols/model-relay.ts').ExecutionUsage) => void | Promise<void>;
 /** Managed background schedules (intervalMs or daily local hour 0-23). */
 schedules?: PluginSchedule[];
 /** Key/value facts appended under /api/state -> runtime.facts. */
 runtimeFacts?: () => Record<string, string | number | boolean | null>;
 /** Observer for task lifecycle events (task.queued, task.running, task.completed, etc.) and custom events. */
 onEvent?: (ev: CoreEvent) => void | Promise<void>;
 /** Only task notifications produced by the kernel. Custom emitCoreEvent calls never reach this hook. */
 onTaskEvent?: (ev: TaskEvent) => void | Promise<void>;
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
 /** Broker paths from brokerRoutes that guest (CLI member) tasks may call; everything else stays fenced. */
 guestRoutes?: string[];
 cliRoutes?: (app: FastifyInstance, ctx: CliContext) => void;
 /** Inbound webhooks from outside services, mounted at /api/hooks/<name>/ (routes are relative: app.post('/', …) is
  *  /api/hooks/<name>). No dashboard login, no Origin check: the route verifies the caller itself (a signature). Every
  *  body arrives raw as a Buffer (req.body; an empty Buffer when none), so a signature can be checked over the exact bytes.
  *  Limits per extension: hookLimits.bodyLimit bytes (default 64 KiB, deployment ceiling defaults to 1 MiB; 413 beyond) and
  *  hookLimits.perMinute requests (default 60, deployment ceiling defaults to 600; 429 beyond). A task a hook creates uses hookOrigin (sdk.ts). */
 hooks?: (app: FastifyInstance) => void;
 hookLimits?: {bodyLimit?: number, perMinute?: number};
 /** Rewrites every chat message to anyone but the owner (to: the destination origin) before the outbound check, e.g. to
  *  put aliases in place of names that must not go out. Keep it to whole tokens: it also runs over code in messages. */
 outbound?: (text: string, to: any) => string;
 /** Rewrites a task's result or error before it goes back to a CLI user (user is the cli_users row). */
 cliRedact?: (user: any, text: string) => string;
 /** owner_config action=<name>, for tasks the owner started himself (checked before run). params: its owner_config
  *  arguments (JSON Schema properties, added to the tool's schema). memberValues: the numeric part a primary workspace member
  *  may change too (label for the prompts, allowed for the check). */
 ownerActions?: Record<string, OwnerAction>;
 /** CLI account operations. Set memberValue to allow changes by members of the primary workspace. */
 cliUserOps?: Record<string, CliUserOp>;
 /** Columns of cli_users (the extension adds them) returned by owner_config friend op=list. Use cliUserInfo for the CLI admin list. */
 cliUserFields?: string[];
 /** @deprecated Use cliUserOps. */
 friendOps?: Record<string, CliUserOp>;
 /** @deprecated Use cliUserFields. */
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
 /** Return account columns and an event summary for CLI account creation or updates. The role is the resulting role. */
 cliUserPatch?: (body: any, ctx: {role: string, roleChanged: boolean, isNew: boolean}) => {columns?: Record<string, any>, note?: string} | undefined;
 /** owner_config action=settings keys (same shape as desk.ts). */
 settings?: Record<string, Setting>;
 /** system: appended to a session's system prompt (keep it constant for a session); turn: to each message's prompt; guest: to the guest (CLI member) system prompt.
  * privacy: bullet lines ("- …") added at the end of the system prompt's confidentiality section. guestBase: the whole guest
  * system prompt in place of the core one (an extension that serves CLI members describes its offer; the first one wins).
  * cli: added to the head of a CLI member's request (user is the cli_users row). cliBusy: what one of the user's requests
  * still in progress holds (e.g. "报告 123（生成中）"), shown with it in that head. */
 prompt?: {system?: (task: PromptTask) => string | undefined, turn?: (task: PromptTask) => string | undefined, guest?: (task: PromptTask) => string | undefined,
  privacy?: (task: PromptTask) => string | undefined, guestBase?: (task: PromptTask) => string | undefined, cli?: (user: any) => string | undefined,
  cliBusy?: (taskId: string) => string | undefined};
 /** file is relative to the extension folder. label: the short name in the system prompt's guide index (default title);
  * after: list it there right after that guide (default at the end). */
 guides?: {id: string, title: string, file: string, ownerOnly?: boolean, label?: string, after?: string}[];
 /** Extra collections below this task's userSkillDir or spaceSkillDir. Each contains <id>/SKILL.md. */
 skillDirs?: (task: SkillTask) => readonly string[];
 /** path prepends trusted tools. appendPath follows the image's tools and is suitable for user environments. */
 container?: (task: any, executor: string) => {mounts?: [host: string, target: string, mode?: 'ro' | 'rw'][], env?: Record<string, string>, path?: string[], appendPath?: string[]} | undefined;
 /** Folders a task may also read and attach files from, besides /workspace and /session: the container path (target,
  *  no trailing slash) and the host folder mounted there (the extension's container hook mounts it). */
 taskFolders?: (task: any) => {target: string, host: string}[];
 /** Data folders, relative to the data root, that the nightly archive and the encrypted export also carry. */
 dataDirs?: string[];
 /** Dashboard connector cards. scenes: space kinds ('private', 'company', 'guest', 'shared') or space ids; default ['private']. */
 connectors?: Record<string, ConnectorDef>;
 /** Global dashboard state for unrestricted administrators. */
 state?: () => any;
 /** Explicit opt-in for team members. Only return data visible to this actor within actor.spaces. */
 stateForActor?: (actor: import('./auth/guard.ts').Actor) => unknown;
 /** Extra lines for the chat command /状态. */
 status?: () => string[];
 /** Added to a (re)started task's continuity record (what it needs to resume: its external actions, …). */
 continuity?: (task: any) => Record<string, any> | undefined;
 /** Lines for a task's memory episode (searchable by recall, e.g. "report 123 (processing)"); a task with any is always remembered. */
 traces?: (task: any) => string[];
 /** Lines for the prompt of a harness taking a task over: everything the task left outside that must not be redone,
  *  complete and with errors (e.g. each external action). Without it the extension's traces are used. */
 takeover?: (task: any) => string[];
 /** A task's executor ended (result, failure or crash): release per-task resources. */
 taskEnd?: (taskId: string) => void | Promise<void>;
 /** Called once after the service started (background loops, timers). */
 start?: (ctx: ExtensionContext) => void | Promise<void>;
 /** Undoes start (timers, processes, connections). An extension with start but no stop can't be replaced while running. */
 stop?: () => void | Promise<void>;
}
export type ExtensionMcpServer = {
 name: string, transport?: 'stdio' | 'http' | 'sse', spaces?: string[],
 url?: string, headers?: Record<string, string>, command?: string, args?: string[], env?: Record<string, string>,
 audience?: string[],
 /** Request origins allowed within the audience and workspace. Webhooks require an exact hook:<extension>[:<connection>] entry. */
 sources?: (Exclude<import('./access/authority.ts').RequestSource, 'hook' | 'overheard'> | `hook:${string}`)[],
};
export type OwnerAction = {description: string, params?: Record<string, any>, memberValues?: {label: string, allowed: (body: any) => boolean},
 run: (w: Worker, body: any) => Promise<any>};
export type UploadTarget = {find: (user: any, id: string) => any, push: (user: any, target: any, rel: string, dest: string) => Promise<string>, hint?: string};
/** @deprecated Use CliUserOp. */
export type FriendOp = CliUserOp;
export type CliUserOp = {description: string, params?: Record<string, any>, memberValue?: boolean, run: (w: Worker, body: any, user: any) => any};
export type LoadedExtension = HeraldExtension & {name: string, dir: string, manifest: ExtensionManifest};
