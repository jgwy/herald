// Small tools Herald writes for itself (owner_config action=extension op=tool_save): a folder with tool.json and a script,
// listed as an MCP tool in every later task of that space. It needs no approval because it adds no power: it runs inside
// the calling task's own container, exactly as if the task had typed the command (same network, files and limits; no
// secrets, no server code). What it adds is persistence, so:
// - only a task the owner started may save or remove one, and he gets a notice each time;
// - the saved copy is the server's (read-only mount /opt/own-tools), a workspace can't change it afterwards;
// - by default only the owner's tasks may call it (tool.json "audience": ["owner","member"] opens it to members);
//   guests and webhook tasks never see or call one.
// tool.json: {"name":"my_…","description":"…","inputSchema":{…},"run":["python3","main.py"],"timeoutSeconds":60}. The
// arguments arrive as JSON on stdin, what it prints is the result.
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {event, root} from '../store.ts';
import {AGENT} from '../profile.mjs';
import {fromHook, ownerSpoke, taskAudience} from '../access/index.ts';
import {fingerprint, walkFiles} from '../ext-store.ts';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const ROOT = join(root, 'owntools');
export const OWN_TOOLS_MOUNT = '/opt/own-tools';
const NAME = /^my_[a-z0-9_]{2,40}$/, RUNNERS = ['node', 'python3', 'bash'];
const MAX_TOOLS = 20, MAX_FILES = 50, MAX_BYTES = 1024 * 1024, MAX_ARGS = 48 * 1024;
// The schema keywords every harness accepts (some drop a tool with any other).
const SCHEMA_KEYS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples']);
export type OwnTool = {name: string, description: string, inputSchema: any, run: string[], timeoutSeconds: number, audience: string[]};

const origin = (t: any) => { try { return JSON.parse(t?.origin || '{}'); } catch { return {}; } };
const spaceDir = (space: string) => join(ROOT, space);
/** The folder to mount read-only into a task's container, or '' for tasks that get none. */
export function ownToolsDir(t: any) {
 if (t.space_id === 'guest' || fromHook(origin(t))) return '';
 const dir = spaceDir(t.space_id);
 // chmod: the service's umask (077) would hide the folder from the container's user.
 if (!existsSync(dir)) { mkdirSync(dir, {recursive: true}); chmodSync(dir, 0o755); }
 return dir;
}
function checkSchema(s: any, path = 'inputSchema') {
 if (!s || typeof s !== 'object' || Array.isArray(s)) throw fail(`${path} 要是对象`);
 for (const k of Object.keys(s)) if (!SCHEMA_KEYS.has(k)) throw fail(`${path} 里不能用 ${k}（各执行器都支持的只有：${[...SCHEMA_KEYS].join('、')}）`);
 for (const [k, v] of Object.entries(s.properties || {})) checkSchema(v, `${path}.${k}`);
 if (s.items) checkSchema(s.items, path + '.items');
 for (const v of s.oneOf || []) checkSchema(v, path + '.oneOf');
}
export function readTool(dir: string): OwnTool {
 let m: any;
 try { m = JSON.parse(readFileSync(join(dir, 'tool.json'), 'utf8')); } catch { throw fail('缺少 tool.json 或不是合法 JSON'); }
 if (!NAME.test(String(m.name || ''))) throw fail('name 要以 my_ 开头，只用小写字母、数字、下划线');
 const description = String(m.description || '').replace(/\s+/g, ' ').trim();
 if (!description || description.length > 400) throw fail('description 要有，最多 400 字');
 if (m.inputSchema?.type !== 'object') throw fail('inputSchema 的 type 要是 object');
 checkSchema(m.inputSchema);
 if (m.inputSchema.properties?.tool) throw fail('参数不能叫 tool');
 const run = Array.isArray(m.run) ? m.run.map(String) : [];
 if (!RUNNERS.includes(run[0]) || run.length < 2 || run.length > 8 || run.some((x: string) => !/^[\w./=-]{1,100}$/.test(x))) throw fail(`run 要像 ["python3","main.py"]，第一个是 ${RUNNERS.join(' / ')}`);
 const audience = Array.isArray(m.audience) ? [...new Set(m.audience.map(String))] as string[] : ['owner'];
 if (!audience.includes('owner') || audience.some(a => !['owner', 'member'].includes(a))) throw fail('audience 只能是 ["owner"] 或 ["owner","member"]');
 return {name: m.name, description, inputSchema: m.inputSchema, run, audience, timeoutSeconds: Math.min(300, Math.max(1, Number(m.timeoutSeconds) || 60))};
}
/** The space's tools; a folder that can't be read is skipped. */
export function ownTools(space: string): OwnTool[] {
 const dir = spaceDir(space);
 if (!existsSync(dir)) return [];
 return readdirSync(dir).filter(n => NAME.test(n)).sort().flatMap(n => { try { return [readTool(join(dir, n))]; } catch { return []; } });
}
/** For the MCP list. The same text for the owner's and members' tasks (the list is part of the prompt-cache prefix, see
 *  toolManifest); who may call is checked at the call. */
export const ownToolList = (t: any) => ownToolsDir(t) ? ownTools(t.space_id).map(x => ({name: x.name, description: `（自制）${x.description}${x.audience.includes('member') ? '' : '（只限本人发起的任务）'}`, inputSchema: x.inputSchema})) : [];

/** A call to an own tool: what to run in the task's container, or null when the name is none. */
export function ownToolCall(t: any, body: any): {command: string, timeoutSeconds: number} | null {
 const name = String(body?.tool || '');
 if (!NAME.test(name)) return null;
 const x = ownToolsDir(t) ? ownTools(t.space_id).find(y => y.name === name) : undefined;
 if (!x) throw fail(`没有自制工具 ${name}`, 404);
 if (!x.audience.includes(taskAudience(t)) || (!x.audience.includes('member') && !ownerSpoke(t))) throw fail(`${name} 只限本人发起的任务使用`, 403);
 const {tool: _tool, ...args} = body;
 const json = JSON.stringify(args);
 if (Buffer.byteLength(json) > MAX_ARGS) throw fail('参数太大，写进文件再传路径', 413);
 return {command: `cd ${OWN_TOOLS_MOUNT}/${name} && printf %s ${Buffer.from(json).toString('base64')} | base64 -d | ${x.run.join(' ')}`, timeoutSeconds: x.timeoutSeconds};
}

/** Saves a folder (already resolved inside the task's workspace) as a tool of the task's space. */
export function saveTool(t: any, src: string, notify: (text: string) => void) {
 if (!ownToolsDir(t)) throw fail('这个任务不能存自制工具', 403);
 const stage = join(ROOT, `.stage-${t.id.slice(0, 8)}-${Date.now()}`);
 mkdirSync(ROOT, {recursive: true, mode: 0o755});
 cpSync(src, stage, {recursive: true, verbatimSymlinks: true});
 try {
  const files = walkFiles(stage);
  if (files.length > MAX_FILES) throw fail(`文件太多（上限 ${MAX_FILES}）`);
  if (files.reduce((n, f) => n + statSync(join(stage, f)).size, 0) > MAX_BYTES) throw fail('太大（上限 1 MB）');
  const x = readTool(stage), target = join(spaceDir(t.space_id), x.name), old = existsSync(target);
  if (!old && ownTools(t.space_id).length >= MAX_TOOLS) throw fail(`这个场景已有 ${MAX_TOOLS} 个自制工具，先删掉不用的`);
  // The service's umask hides files from the container user.
  const open = (d: string) => { chmodSync(d, 0o755); for (const n of readdirSync(d)) { const f = join(d, n); if (statSync(f).isDirectory()) open(f); else chmodSync(f, 0o644); } };
  open(stage);
  if (old) rmSync(target, {recursive: true, force: true});
  renameSync(stage, target);
  const sha = fingerprint(target, files).slice(0, 12);
  event('config', `自制工具 ${x.name} 已${old ? '更新' : '保存'}（${t.space_id}，${sha}）：${x.description.slice(0, 100)}`, t.space_id, t.id);
  notify(`${AGENT} 给自己${old ? '更新了' : '加了'}一个小工具 ${x.name}（${t.space_id}）：${x.description.slice(0, 200)}\n只在任务容器里运行，权限和任务本身一样。不要的话说「删掉 ${x.name}」。`);
  return {ok: true, tool: x.name, updated: old, files, sha, audience: x.audience, note: `这个任务里现在就能用：echo '{…}' | herald-tool ${x.name}；下一个任务起出现在工具清单里`};
 } finally {
  rmSync(stage, {recursive: true, force: true});
 }
}
export function removeTool(t: any, name: any) {
 const n = String(name || ''), dir = join(spaceDir(t.space_id), n);
 if (!NAME.test(n) || !existsSync(dir)) throw fail(`这个场景没有自制工具 ${n}`, 404);
 rmSync(dir, {recursive: true, force: true});
 event('config', `自制工具 ${n} 已删除（${t.space_id}）`, t.space_id, t.id);
 return {ok: true, removed: n};
}
