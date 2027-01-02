import {t as tr} from './i18n/server.ts';
// The Harness interface every harnesses/<id>/harness.ts implements, task roles and efforts, and loading the harness
// folders at startup (loadHarnesses, harnessOf, allHarnesses). Part of the harness facade (harness.ts).
import {bundledDirs,harnessDirs} from './extension-paths.ts';
import {requireCompatible} from './version.ts';
import {readFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {type FastifyInstance} from 'fastify';
import {modules} from './modules.ts';
import {profile} from './profile.mjs';
import {executionConfig, type ExecutionProvider} from './execution/profiles.ts';
import {registerConnectors, type ConnectorDef, type Setting, type TaskRoleMeta} from './extensions.ts';
/** What a task is, for picking its model and effort: work (direct conversations & escalated tasks), listen (overheard
 *  rounds in isolated lightweight sessions), light (background knowledge passes & tidy), or cli (a request from a CLI member).
 *  Plugins may register additional custom roles via registerTaskRole(). */
export type Role = 'work' | 'listen' | 'light' | 'cli' | (string & {});
export const ROLES: Role[] = ['work', 'listen', 'light', 'cli'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CUSTOM_ROLES = new Map<string, TaskRoleMeta>();
/** Register a custom task role (and optional metadata) so plugins can classify and route specialized work. */
export function registerTaskRole(role: string, meta?: TaskRoleMeta): void;
export function registerTaskRole(role: TaskRoleMeta & {id: string}): void;
export function registerTaskRole(role: string | (TaskRoleMeta & {id: string}), options: TaskRoleMeta = {}) {
 const {id: raw, ...meta} = typeof role === 'string' ? {...options, id: role} : role || {};
 const id = typeof raw === 'string' ? raw.trim() : '';
 if (!id || Object.hasOwn(Object.prototype, id)) throw new Error(tr("Invalid task role.", "task role 无效"));
 if (meta.defaultEffort && !EFFORTS.includes(meta.defaultEffort)) throw new Error(tr("Invalid defaultEffort for the task role.", "task role defaultEffort 无效"));
 CUSTOM_ROLES.set(id, {...meta});
 if (!ROLES.includes(id)) ROLES.push(id);
}
export const taskRoleMeta = (id: string) => CUSTOM_ROLES.get(id);
/** Returns all known task roles (built-in and plugin-registered) with their metadata. */
export function taskRoles(): {id: string; builtin: boolean; meta: Record<string, any>}[] {
 const builtin = new Set(['work', 'listen', 'light', 'cli']);
 return ROLES.map(id => ({id, builtin: builtin.has(id), meta: CUSTOM_ROLES.get(id) || {}}));
}

/** One field of a harness's model connection, as the dashboard form shows it. */
export interface HarnessField {
 key: string, label: string, secret?: boolean, type?: 'text' | 'number', required?: boolean, placeholder?: string, help?: string,
}

export interface Harness {
 /** = folder name; stored in tasks.executor. */
 id: string;
 label: string;
 description?: string;
 /** The model connection, stored sealed as credential('private', kind). Harnesses that log in instead (a subscription)
  *  leave it out and report readiness from their own login state. */
 connection?: {kind: string, fields: HarnessField[]};
 /** Supported host-managed profile protocols. Opt in only when using executionRelay(). */
 executionProfiles?: readonly ExecutionProvider['protocol'][];
 /** Models. perRole: a model per task role (settings harnessModels[id]); otherwise every role uses the connection's
  *  `model` field. defaults: per role (or `work` for all). */
 models?: {perRole?: boolean, defaults?: Partial<Record<Role, string>>, suggestions?: string[], pattern?: RegExp};
 /** The model for a role in a scene, when it is not simply the setting / connection model (e.g. a scene's own connection). */
 model?(space: string, role: Role): string | undefined;
 /** Extra fields for the runner's input (e.g. the model's context window). */
 input?(task: any, space: string, protocol?: ExecutionProvider['protocol']): Record<string, any>;
 /** External MCP transports the runner can actually mount. An empty list disables injection. */
 mcpTransports?: readonly ('stdio' | 'http' | 'sse')[];
 /** Where the agent loop runs. container: core runs `docker run -i … node <runner>` with the input on stdin (the
  *  harness folder is mounted at /opt/worker/harnesses/<id>/, next to the image's node_modules). host: core starts the
  *  container as a shell, prepares /session, then spawns `node <driver>` on the host with the input on stdin. */
 launch: {where: 'container', runner: string} | {where: 'host', driver: string};
 /** Whether it is configured and may run now (logged in, key present). Being down or over its limit is tracked by the core. */
 ready(): {ok: boolean, reason?: string};
 /** Extra lines for the dashboard / owner_config executor status. */
 status?(): Record<string, any>;
 /** Lines for the chat /状态 reply (usage, quota). */
 statusLines?(): string[];
 /** This conversation already has a native session of this harness (so it resumes it and needs no hand-over text). */
 hasSession(home: string, key: string, sessionScope?: string): boolean;
 /** Loads and keeps the task's memory folder itself (input.memoryDir); otherwise the core shows MEMORY.md in the note. */
 nativeMemory?: boolean;
 /** Whether a fresh native session gets the hand-over text of earlier turns (default true). */
 handoff?: boolean;
 /** The run hit a usage limit: when it resets (ISO), from its error or its last words. */
 limitReset?(error: string, lastSaid: string): string | null;
 /** The model's own safeguards refused the turn: another harness should take it. */
 refused?(error: string): boolean;
 /** The account itself can't run now (login expired, subscription unpaid): a short reason, else null. The harness
  *  leaves the rotation for a while (AUTH_PAUSE_MS) and the task goes on with the next one. */
 authFailed?(error: string): string | null;
 /** Its model calls go through a broker relay that records them in `usage` (so a failed run can be traced to the model service). */
 relayed?: boolean;
 /** Its model relay paths (exact, or a prefix ending in /): CLI tasks may reach them too. */
 relayRoutes?: string[];
 /** Broker routes (model relays). */
 brokerRoutes?(app: FastifyInstance, ctx: {worker: (req: any, opts?: boolean | {allowCheckpoint?: boolean; fresh?: boolean}) => any}): void;
 /** Dashboard API routes (login flows). */
 routes?(app: FastifyInstance): void;
 /** Cards on the 连接 page (e.g. an account login), registered like extensions' cards (order defaults to first). */
 connectors?: Record<string, ConnectorDef>;
 /** owner_config settings keys of this harness. */
 settings?: Record<string, Setting>;
 /** Summarise an idle session of its own while the prompt cache is warm (optional). */
 compact?(job: {
  sessionKey: string, space: string, mode: string, instructions: string, maxOutputTokens: number, onDone: (ok: boolean) => void,
 }): any;
 /** The process name that marks a host driver still running after a control-service restart. */
 driverMarker?: string;
}
export type LoadedHarness = Harness & {dir: string};


export const harnesses = new Map<string, LoadedHarness>();
export const allHarnesses = () => [...harnesses.values()];
export const harnessOf = (id: string | null | undefined) => (id && harnesses.get(id)) || null;
export const harnessLabel = (id: string) => harnessOf(id)?.label || id;
export const harnessRelayRoutes = () => allHarnesses().flatMap(h => h.relayRoutes || []);

/** A harness folder's harness.json; throws when it is missing or not JSON. */
function readManifest(dir: string) {
 try {
  return JSON.parse(readFileSync(join(dir, 'harness.json'), 'utf8'));
 } catch {
  throw new Error(tr("Missing or invalid harness.json.", "缺少或无法解析 harness.json"));
 }
}
/** Loads harnesses/<id>/harness.ts (profile.harnesses, when set, lists which), plus folders in HERALD_HARNESSES. */
export async function loadHarnesses() {
 // Reject malformed declarations at startup, before repeatedly dispatching the same queued task.
 executionConfig();
 const want: string[] | null = Array.isArray((profile as any).harnesses) ? (profile as any).harnesses : null;
 const builtin = bundledDirs('harness');
 const available = harnessDirs(builtin);
 const included = new Set(builtin);
 for (const dir of available) {
  if (!modules.harnesses && want && included.has(dir) && !want.includes(basename(dir))) continue;
  try {
   const manifest = readManifest(dir);
   if (manifest.name !== dir.split('/').pop() || !/^\d+\.\d+\.\d+/.test(String(manifest.version))) {
    throw new Error(tr("harness.json must declare the directory name and a version in x.y.z format.", "harness.json 要有 name（= 文件夹名）和 version（x.y.z）"));
   }
   if (harnesses.has(manifest.name)) throw new Error(tr("Duplicate harness name.", "重名"));
   const warn = requireCompatible(manifest);
   if (warn) console.warn(`[harness ${dir.split('/').pop()}] ${warn}`);
   const h: Harness = (await import(pathToFileURL(join(dir, 'harness.ts')).href)).default;
   if (!h?.id || h.id !== dir.split('/').pop()) throw new Error(tr("The harness ID must match the directory name ({first}).", "id 必须与文件夹名一致（{first}）", {first: h?.id}));
   if (harnesses.has(h.id)) throw new Error(tr("Duplicate harness name.", "重名"));
   harnesses.set(h.id, Object.assign(Object.create(Object.getPrototypeOf(h), Object.getOwnPropertyDescriptors(h)), {dir}));
   if (h.connectors) {
    const cards = Object.entries(h.connectors).map(([id, c]) => [id, {order: 'first' as const, ...c}]);
    registerConnectors(Object.fromEntries(cards));
   }
  } catch (e: any) {
   console.error('[harness]', dir, String(e?.message || e).slice(0, 300));
  }
 }
 console.log('[harnesses]', [...harnesses.keys()].join(', '));
}
