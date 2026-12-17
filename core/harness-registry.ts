// The Harness interface every harnesses/<id>/harness.ts implements, task roles and efforts, and loading the harness
// folders at startup (loadHarnesses, harnessOf, allHarnesses). Part of the harness facade (harness.ts).
import {requireCompatible} from './version.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {type FastifyInstance} from 'fastify';
import {profile} from './profile.mjs';
import {registerConnectors, type ConnectorDef, type Setting} from './extensions.ts';
import {label} from './harness-failover.ts';
import {ready, routes} from './harness-state.ts';
/** What a task is, for picking its model and effort: work, Q&A, background (knowledge passes, overheard rounds),
 *  a friend's CLI request, or an overheard round in a quiet group (a cheap model decides whether to speak). */
export type Role = 'work' | 'qa' | 'light' | 'cli' | 'quiet';
export const ROLES: Role[] = ['work', 'qa', 'light', 'cli', 'quiet'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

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
 /** Models. perRole: a model per task role (settings harnessModels[id]); otherwise every role uses the connection's
  *  `model` field. defaults: per role (or `work` for all). */
 models?: {perRole?: boolean, defaults?: Partial<Record<Role, string>>, suggestions?: string[], pattern?: RegExp};
 /** The model for a role in a scene, when it is not simply the setting / connection model (e.g. a scene's own connection). */
 model?(space: string, role: Role): string | undefined;
 /** Extra fields for the runner's input (e.g. the model's context window). */
 input?(task: any, space: string): Record<string, any>;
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
 hasSession(home: string, key: string): boolean;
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
 brokerRoutes?(app: FastifyInstance, ctx: {worker: (req: any, allowCheckpoint?: boolean) => any}): void;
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

const ROOT = resolve('harnesses');
export const harnesses = new Map<string, LoadedHarness>();
export const allHarnesses = () => [...harnesses.values()];
export const harnessOf = (id: string | null | undefined) => (id && harnesses.get(id)) || null;
export const harnessLabel = (id: string) => harnessOf(id)?.label || id;

/** The harness folders under harnesses/: not hidden (. or _), with a harness.ts. */
function harnessDirs(): string[] {
 if (!existsSync(ROOT)) return [];
 return readdirSync(ROOT, {withFileTypes: true})
  .filter(d => d.isDirectory() && !/^[._]/.test(d.name) && existsSync(join(ROOT, d.name, 'harness.ts')))
  .map(d => join(ROOT, d.name));
}
/** A harness folder's harness.json; throws when it is missing or not JSON. */
function readManifest(dir: string) {
 try {
  return JSON.parse(readFileSync(join(dir, 'harness.json'), 'utf8'));
 } catch {
  throw new Error('缺少或无法解析 harness.json');
 }
}
/** Loads harnesses/<id>/harness.ts (profile.harnesses, when set, lists which), plus folders in HERALD_HARNESSES. */
export async function loadHarnesses() {
 const want: string[] | null = Array.isArray((profile as any).harnesses) ? (profile as any).harnesses : null;
 const dirs = harnessDirs();
 const extra = String(process.env.HERALD_HARNESSES || '').split(/[,:]/).filter(Boolean).map(d => resolve(d));
 for (const dir of [...dirs.filter(d => !want || want.includes(d.split('/').pop()!)), ...extra]) {
  try {
   const manifest = readManifest(dir);
   if (manifest.name !== dir.split('/').pop() || !/^\d+\.\d+\.\d+/.test(String(manifest.version))) {
    throw new Error('harness.json 要有 name（= 文件夹名）和 version（x.y.z）');
   }
   const warn = requireCompatible(manifest);
   if (warn) console.warn(`[harness ${dir.split('/').pop()}] ${warn}`);
   const h: Harness = (await import(pathToFileURL(join(dir, 'harness.ts')).href)).default;
   if (!h?.id || h.id !== dir.split('/').pop()) throw new Error(`id 必须与文件夹名一致（${h?.id}）`);
   if (harnesses.has(h.id)) throw new Error('重名');
   harnesses.set(h.id, {...h, dir});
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
