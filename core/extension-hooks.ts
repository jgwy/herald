// The points where the core asks extensions: tools and MCP servers, owner actions and friend ops, prompt text,
// sections, container extras, connectors, status lines, outbound rewrites and routes. Part of the extensions facade
// (extensions.ts).
import {mountIsolated, onPluginFailed} from './isolate.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {channelOf} from './channel.ts';
import {join, resolve} from 'node:path';
import {type FastifyInstance} from 'fastify';
import {extraConnectors} from './store.ts';
import {configDir} from './profile.mjs';
import {taskAudience, type Audience} from './access/who.ts';
import {savedDataDirs} from './ext-store.ts';
import {RESERVED, extensions, fail, mcpTools, tools, unregister} from './extension-loader.ts';
import {type BrokerContext, CORE_CONNECTORS, type ConnectorDef, type HeraldExtension, type PromptTask, type Setting, type Worker} from './extension-types.ts';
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
export function containerExtras(task: any, executor: string) {
 const out = {mounts: [] as [string, string, string][], env: {} as Record<string, string>, path: [] as string[]};
 for (const e of extensions) {
  // A throwing hook must not stop every task's container from starting: that extension's mounts are skipped.
  let c: any;
  try { c = e.container?.(task, executor); } catch (err: any) { console.error(`[extension ${e.name}] container hook:`, String(err?.message || err).slice(0, 200)); continue; }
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
