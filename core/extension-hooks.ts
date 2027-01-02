import {hostActionList} from './host-actions.ts';
import {requestSource,taskOrigin} from './access/authority.ts';
import {t as tr} from './i18n/server.ts';
import {teamContext} from './team/context.ts';
// The points where the core asks extensions: tools and MCP servers, owner actions and CLI account operations, prompt text,
// sections, container extras, connectors, status lines, outbound rewrites and routes. Part of the extensions facade
// (extensions.ts).
import {failedPlugins, mountIsolated, onPluginFailed} from './isolate.ts';
import {lstatSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {type FastifyInstance} from 'fastify';
import {configDir} from './profile.mjs';
import {fromHook, ownerApproved, taskAudience, validHookOrigin, type Audience} from './access/who.ts';
import {savedDataDirs} from './ext-store.ts';
import {extensionReady} from './extension-start.ts';
import {builtinRole} from './tasks/role.ts';
import type {CacheTtlContext, ExtensionMcpServer, TaskRoute, TaskRouteContext} from './extension-types.ts';
import {RESERVED, extensions, fail, mcpTools, tools, unregister} from './extension-loader.ts';
import {type AuthProvider, type BrokerContext, type CoreEvent, type TaskEvent, type HeraldExtension, type PromptTask, type Setting, type Worker} from './extension-types.ts';
const visible = (tool: {audience?: Audience[]}, a: Audience) => (tool.audience || ['owner', 'member']).includes(a);
// Keep owner and member tool manifests identical so switching speakers inside a shared session preserves prompt cache;
// runtime access checks still enforce visible() strictly inside extensionCall().
const manifestVisible = (tool: {audience?: Audience[]}, a: Audience) => a === 'guest' ? visible(tool, 'guest') : visible(tool, 'owner') || visible(tool, 'member');

// Hook tools are an explicit opt-in by the receiving extension. A hook name in the
// request body is never an identity. Recheck this at both discovery and dispatch.
export function hookToolAllowed(task: any, name: string) {
 const entry = tools.get(name);
 if (!entry?.tool.hookOnly || task.status !== 'running' || task.space_id === 'guest' || task.mode === 'distill') return false;
 const origin = taskOrigin(task);
 if (origin.connectionGrantId && !origin.connectionTools?.includes(name)) return false;
 return requestSource(task) === 'hook' && validHookOrigin(origin) && origin.hook === entry.ext.name
  && visible(entry.tool, taskAudience(task)) && extensionReady(entry.ext);
}

/** Tool list for the MCP server (GET /tools): what this task may call, plus extension owner_config actions and the search flag. */
export function toolManifest(task: any) {
 const a = taskAudience(task);
 const hook=fromHook(taskOrigin(task));
 const restricted=hook || a==='guest';
 const cliUserOps = restricted ? [] : cliUserOpList();
 return {
  tools: [
   ...[...tools].filter(([name, x]) => !x.alias && (x.tool.hookOnly ? hookToolAllowed(task, name) : !hook && manifestVisible(x.tool, a))).map(([name, {tool}]) => ({name, description: tool.description, inputSchema: tool.inputSchema, ...(tool.mcpResult ? {mcpResult: true} : {}), ...(tool.mcp === false ? {mcp: false} : {}), ...(tool.after ? {after: tool.after} : {}), ...(tool.help !== undefined ? {help: tool.help} : {})})),
   ...[...mcpTools].filter(([, m]) => !hook && manifestVisible(m, a)).map(([name, m]) => ({name, description: m.description, inputSchema: m.inputSchema, ...(m.forward ? {forward: m.forward} : {}), ...(m.dispatch ? {dispatch: true} : {}), ...(m.mcpResult ? {mcpResult: true} : {}), ...(m.after ? {after: m.after} : {})})),
  ],
  // Keep tool definitions stable for prompt caching. The broker checks access on each call.
  ownerActions: restricted ? [] : [...ownerActionList(), ...(a==='owner' ? hostActionList() : ownerApproved(task) ? hostActionList(true) : [])],
  cliUserOps, friendOps: cliUserOps, // Older MCP clients use the same filtered list.
  sections: restricted ? {} : {context: sectionList('context'), history: sectionList('history'), ops: sectionList('ops')},
  webSearch: !taskOrigin(task).connectionGrantId && !!searchProvider(),
 };
}
/** An extension tool call: the tool and its arguments, or null for a core tool. Throws 403 when this task's audience may not use it. */
export function extensionCall(task: any, body: any) {
 const x = tools.get(String(body?.tool || ''));
 if (!x) return null;
 if (x.tool.hookOnly ? !hookToolAllowed(task, String(body.tool)) : !visible(x.tool, taskAudience(task))) throw fail(tr('This task cannot use {tool}.','当前任务不能使用 {tool} 工具',{tool:body.tool}), 403);
 const {tool: _name, ...args} = body || {};
 return {name: String(body.tool), tool: x.tool, args, mutating: !!x.tool.mutating?.(args)};
}
export const toolNames = () => ({taken: [...RESERVED, ...tools.keys(), ...mcpTools.keys()]});
export const hasExtensionTool = (name: string) => tools.has(name);
/** Runs an extension tool from core code (e.g. the CLI pushing an upload into a CLI workspace); throws 404 when no extension has it. */
export function runExtensionTool(name: string, w: Worker, args: any) { const x = tools.get(name); if (!x) throw fail(`没有 ${name} 工具（扩展未加载）`, 404); return x.tool.run(w, args); }
export const guestAllowed = (task: any, name: string) => { const x = tools.get(name); return !!x && visible(x.tool, taskAudience(task)); };
export const guestRoutes = () => new Set(extensions.flatMap(e => e.guestRoutes || []));

/** Every extension's MCP servers for one task (before the audience filter). */
export function extensionMcpServers(task: any): (ExtensionMcpServer & {ext: string})[] {
 return extensions.flatMap(e => {
  try { return (e.mcpServers?.(task) || []).map(s => ({...s, ext: e.name})); }
  catch (err: any) { console.error('[mcpServers]', e.name, String(err?.message || err).slice(0, 200)); return []; }
 });
}

export const searchProvider = () => extensions.find(e => e.webSearch)?.webSearch || null;

export function ownerActionOf(name: string) { for (const e of extensions) { const a = e.ownerActions?.[name]; if (a) return a; } return null; }
export const ownerActionList = () => extensions.flatMap(e => Object.entries(e.ownerActions || {}).map(([name, a]) => ({name, description: a.description, params: a.params || {}})));
export function cliUserOpOf(name: string) { for (const e of extensions) { const ops = e.cliUserOps; if (ops && Object.hasOwn(ops, name)) return ops[name]; } return null; }
export const cliUserOpList = () => extensions.flatMap(e => Object.entries(e.cliUserOps || {}).map(([name, o]) => ({name, description: o.description, params: o.params || {}})));
export const cliUserFields = () => [...new Set(extensions.flatMap(e => e.cliUserFields || []))];
/** List the extension operations available to members of the primary workspace. */
export function memberValueLabels() {
 const actions = extensions.flatMap(e => Object.values(e.ownerActions || {}).flatMap(a => a.memberValues ? [a.memberValues.label] : []));
 const ops = extensions.flatMap(e => Object.entries(e.cliUserOps || {}).filter(([, o]) => o.memberValue === true).map(([name]) => name));
 return {actions, cliUserOps: ops};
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
/** Extension details of a task for herald_ops action=task (e.g. pending transfers). */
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
/** What extensions add to the head of a CLI member's request. */
export function cliPrompt(user: any) { return extensions.map(e => { try { return e.prompt?.cli?.(user); } catch { return undefined; } }).filter(Boolean).join(''); }
/** config/persona.md: the deployment's own words appended to every (non-guest) system prompt. */
export function persona() { try { return readFileSync(join(configDir, 'persona.md'), 'utf8').trim(); } catch { return ''; } }

export const extensionGuides = () => extensions.flatMap(e => (e.guides || []).map(g => ({...g, file: resolve(e.dir, g.file)})));

/** Skill folders shipped by extensions: extensions/<name>/skills/<skill>/SKILL.md. */
export function extensionSkills() {
 return extensions.flatMap(e => {
  const base = e.dir && join(e.dir, 'skills');
  if (!base || !lstatSync(base, {throwIfNoEntry: false})?.isDirectory()) return [];
  return readdirSync(base, {withFileTypes: true})
   .filter(x => x.isDirectory() && /^[A-Za-z0-9._-]+$/.test(x.name) && lstatSync(join(base, x.name, 'SKILL.md'), {throwIfNoEntry: false})?.isFile())
   .map(x => ({id: x.name, dir: join(base, x.name), ext: e.name}));
 });
}

/** The knowledge layer enforces scope and validates the returned directories. */
export function extensionSkillDirs(task: import('./extension-types.ts').SkillTask) {
 const dirs = new Set<string>();
 for (const e of extensions) {
  try {
   const paths = e.skillDirs?.(task);
   if (Array.isArray(paths)) {
    for (const path of paths) if (typeof path === 'string' && path.startsWith('/')) dirs.add(resolve(path));
   } else if (paths) void Promise.resolve(paths).catch(() => {});
  } catch { console.error('[skillDirs]', e.name, '技能目录加载失败'); }
 }
 return [...dirs];
}

/** The extensions' extra task folders (taskFolders hooks). */
export function taskFolders(task: any) {
 const out: {target: string, host: string}[] = [];
 if (taskOrigin(task).connectionGrantId) return out;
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
export function containerExtras(task: any, executor: string) {
 const out = {mounts: [] as [string, string, string][], env: {} as Record<string, string>, path: [] as string[], appendPath: [] as string[]};
 if (taskOrigin(task).connectionGrantId) return out;
 for (const e of extensions) {
  // A throwing hook must not stop every task's container from starting: that extension's mounts are skipped.
  let c: any;
  try { c = e.container?.(task, executor); } catch (err: any) { console.error(`[extension ${e.name}] container hook:`, String(err?.message || err).slice(0, 200)); continue; }
  if (!c) continue;
  for (const [host, target, mode] of c.mounts || []) out.mounts.push([host, target, mode || 'ro']);
  Object.assign(out.env, c.env || {});
  for (const key of ['path', 'appendPath'] as const) {
   if (!Array.isArray(c[key])) continue;
   for (const path of c[key]) {
    if (typeof path === 'string' && path.startsWith('/') && !/[:\x00-\x1f]/.test(path)) out[key].push(resolve(path));
   }
  }
 }
 return out;
}

export function extensionState(actor: import('./auth/guard.ts').Actor, restricted: boolean) {
 const enabled = restricted ? extensions.filter(e => e.stateForActor) : extensions;
 if (!enabled.length) return undefined;
 return Object.fromEntries(enabled.map(e => {
  try {
   const value = restricted || !e.state ? e.stateForActor?.(actor) : e.state();
   return [e.name, value ?? null];
  } catch { return [e.name, null]; }
 }));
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

// ---- Extension hooks ----

/** Routes must be registered before the host starts extensions. */
export function registeredAuthProviders(): (AuthProvider & {ext: string})[] {
 return extensions.flatMap(e => (e.authProviders || []).map(p => ({...p, ext: e.name})));
}
/** Only providers whose extension has finished starting can accept a login. */
export function authProviders() {
 return extensions.filter(extensionReady).flatMap(e => (e.authProviders || []).map(p => ({...p, ext: e.name})));
}
/** Discovery and route handlers use the same synchronous opt-in check. */
export function authProviderEnabled(p: AuthProvider & {ext: string}) {
 if (!/^[a-z0-9_-]{1,40}$/.test(p.id) || failedPlugins.has('auth-provider ' + p.id)) return false;
 try {
  const value: unknown = p.enabled();
  if (value instanceof Promise) void value.catch(() => {});
  return value === true;
 } catch {
  console.error('[authProvider]', p.ext, p.id, '登录方式检查失败');
  return false;
 }
}
/** Public summary of enabled auth providers for `/api/auth/status -> providers[]`. */
export function publicAuthProviders(): {id: string; label: string; startUrl: string; extension: string}[] {
 return authProviders().filter(authProviderEnabled).map(p => ({id: p.id, label: p.label, startUrl: p.startUrl, extension: p.ext}));
}
/** Runs extension `inbound.before` hooks sequentially. Returns `{drop: true}` / `{reply: string}` / `{text?: string}` or null. */
export async function inboundBefore(m: any, ctx: any): Promise<any> {
 let cur = m;
 for (const e of extensions) {
  const fn = e.inbound?.before;
  if (!fn) continue;
  try {
   const res = await fn(cur, ctx);
   if (res === false || (res && 'drop' in res && res.drop)) return {drop: true};
   if (res && 'reply' in res && typeof res.reply === 'string') return {reply: res.reply};
   if (res && 'm' in res && res.m) cur = res.m;
   else if (res && 'text' in res && typeof res.text === 'string') cur = {...cur, text: res.text};
  } catch (err: any) { console.error('[inbound.before]', e.name, String(err?.message || err).slice(0, 200)); }
 }
 return cur === m ? null : {m: cur};
}
/** Runs a matching extension slash command (`inbound.commands`). Returns reply text, or null if unhandled. */
export async function inboundCommand(command: string, ctx: {space: string; origin: any; sessionBase: string; isOwner: boolean; m?: any}): Promise<string | null> {
 const trimmed = command.trim();
 if (!trimmed.startsWith('/')) return null;
 const spaceIdx = trimmed.search(/\s/);
 const head = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
 const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx).trim();
 for (const e of extensions) {
  const cmd = e.inbound?.commands?.[head];
  if (!cmd) continue;
  if (cmd.ownerOnly && !ctx.isOwner) return null;
  try {
   const out = await cmd.run(arg, {...ctx, command: trimmed});
   return typeof out === 'string' && out ? out : null;
  } catch (err: any) {
   console.error('[inbound.command]', e.name, head, String(err?.message || err).slice(0, 200));
   return String(err?.message || err).slice(0, 200);
  }
 }
 return null;
}
/** Additional outbound check reasons from loaded extensions. */
export function extensionOutboundChecks(origin: any, body: string, ctx: {task: any; read: string[]}): string[] {
 const out: string[] = [];
 for (const e of extensions) {
  if (!e.outboundChecks) continue;
  try {
   const reasons = e.outboundChecks(origin, body, ctx);
   if (Array.isArray(reasons)) out.push(...reasons.filter(Boolean).map(String));
  } catch (err: any) { console.error('[outboundChecks]', e.name, String(err?.message || err).slice(0, 200)); }
 }
 return out;
}
/** First non-null task route classification from loaded extensions. */
export function extensionRouteTask(task: any, origin: any, context?: Omit<TaskRouteContext,'team'>): TaskRoute | null {
 for (const e of extensions) {
  if (!e.routeTask) continue;
  try {
   // A classifier may annotate its own copy. Never pass those edits to authorization or dispatch.
   const hit = e.routeTask(structuredClone(task), structuredClone(origin), structuredClone({team:teamContext(task), ...(context ?? {
    builtinRole: builtinRole(task, origin), sessionKey: task.session_key || '', previous: null, cacheWarm: false,
   })}));
   if (typeof hit?.role === 'string' && hit.role.trim()) return {...hit, role: hit.role.trim()};
  } catch (err: any) { console.error('[routeTask]', e.name, String(err?.message || err).slice(0, 200)); }
 }
 return null;
}
/** First valid cache estimate wins. An unavailable estimator must not block dispatch. */
export function extensionCacheTtlMs(context: CacheTtlContext, defaultTtlMs: number): number {
 for (const e of extensions) {
  if (!e.cacheTtlMs) continue;
  try {
   const ms = e.cacheTtlMs({...context, defaultTtlMs});
   if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0) return ms;
  } catch { console.error('[cacheTtlMs]', e.name, '缓存时长估算失败'); }
 }
 return defaultTtlMs;
}
/** First candidate harness ID chosen by a loaded extension's `selectHarness` hook, or null to defer. */
export function extensionSelectHarness(task: any, role: string, candidates: string[]): string | null {
 for (const e of extensions) {
  if (!e.selectHarness) continue;
  try {
   const pick = e.selectHarness(structuredClone(task), role, [...candidates]);
   if (pick && candidates.includes(pick)) return pick;
  } catch (err: any) { console.error('[selectHarness]', e.name, String(err?.message || err).slice(0, 200)); }
 }
 return null;
}
/** Merged runtime facts contributed by extensions for `/api/state -> runtime.facts`. */
export function runtimeFacts(): Record<string, string | number | boolean | null> {
 const out: Record<string, string | number | boolean | null> = {};
 for (const e of extensions) {
  if (!e.runtimeFacts) continue;
  try {
   const facts = e.runtimeFacts();
   if (facts && typeof facts === 'object') Object.assign(out, facts);
  } catch (err: any) { console.error('[runtimeFacts]', e.name, String(err?.message || err).slice(0, 200)); }
 }
 return out;
}
function notify(name: string, type: string, deliver: () => void | Promise<void>) {
 const failed = () => console.error('[onEvent]', name, type, '事件处理失败');
 try {
  const pending = deliver();
  if (pending) void Promise.resolve(pending).catch(failed);
 } catch { failed(); }
}
/** Custom messages go only to the general event hook, even if the type resembles a task event. */
export function emitCoreEvent(ev: CoreEvent) {
 const ts = ev.ts || new Date().toISOString();
 for (const e of extensions) {
  if (e.onEvent) notify(e.name, ev.type, () => e.onEvent!({...ev, ts}));
 }
}
/** Task summaries come straight from storage. Keep each observer's view independent. */
export function emitTaskEvent(ev: TaskEvent) {
 Object.freeze(ev.data);
 Object.freeze(ev);
 for (const e of extensions) {
  if (e.onTaskEvent) notify(e.name, ev.type, () => e.onTaskEvent!(ev));
  if (e.onEvent) notify(e.name, ev.type, () => e.onEvent!({...ev, data: {...ev.data}}));
 }
}
// Each extension's routes in a scope of their own (core/isolate.ts): a clash or a throwing route function marks only that
// extension failed (its routes answer 503) and unloads it; the service and the other extensions keep running.
onPluginFailed(label => {
 if (!label.startsWith('extension ')) return;
 const e = extensions.find(x => x.name === label.slice('extension '.length));
 if (e) unregister(e);
});
export function mountRoutes(app: FastifyInstance) { for (const e of extensions) if (e.routes) mountIsolated(app, `extension ${e.name}`, s => e.routes!(s)); }
export function mountBrokerRoutes(app: FastifyInstance, ctx: BrokerContext) { for (const e of extensions) if (e.brokerRoutes) mountIsolated(app, `extension ${e.name}`, s => e.brokerRoutes!(s, ctx)); }

/** Only IDs in the host's original candidate set can affect scheduling. */
export function extensionSelectExecutionProfile(task: any, role: string, harness: string,
 profiles: readonly import('./execution/profiles.ts').ExecutionProfile[],
 providers: ReadonlyMap<string, import('./execution/profiles.ts').ExecutionProvider>) {
 const candidates = Object.freeze(profiles.map(p => Object.freeze({
  id: p.id, provider: p.provider, model: p.model, effort: p.effort, protocol: providers.get(p.provider)!.protocol,
  cacheTtlMs: p.cacheTtlMs, currency: p.currency, inputPrice: p.inputPrice, outputPrice: p.outputPrice,
  cachePrice: p.cachePrice, cacheWritePrice: p.cacheWritePrice,
 })));
 const context = Object.freeze({team: teamContext(task), role, harness, candidates});
 for (const e of extensions) {
  if (!e.selectExecutionProfile || !extensionReady(e)) continue;
  try {
   const id = e.selectExecutionProfile(structuredClone(task), context);
   if (typeof id === 'string') {
    const selected = profiles.find(p => p.id === id);
    if (selected) return selected;
   } else if (id != null) void Promise.resolve(id).catch(() => {});
  } catch { console.error('[selectExecutionProfile]', e.name, '执行档案选择失败'); }
 }
 return profiles[0];
}

export function emitExecutionUsage(event: import('./protocols/model-relay.ts').ExecutionUsage) {
 for (const e of extensions) {
  if (e.onExecutionUsage && extensionReady(e)) notify(e.name, 'execution.usage', () => e.onExecutionUsage!(event));
 }
}
