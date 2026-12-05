// Herald's extensions of itself (owner_config action=extension). Two kinds, by how much power the code gets:
// - Own tools (op=tool_save, owntools.ts): scripts that run in the calling task's container. No approval.
// - Server extensions (op=install): code inside the service process, every secret in reach. The owner approves the exact
//   files: only a task he started (ownerSpoke) or a request he approved (ownerApproved) may propose, the folder is staged, checked and fingerprinted, he answers in
//   his own chat (requireApproval; no task can approve it, desk.ts), and only files with that fingerprint are ever loaded
//   (core/extensions.ts checks at each start).
// To change an installed one: op=source copies the running version's files into the task's workspace.
// Before asking: op=api (the live SDK), op=check (the installer's checks), op=try (run in a sandbox, trial.ts).
// After approval it is loaded into the running service when it can be (no HTTP routes, a stop for its start), else the
// service restarts through the safe restart command (profile.ops.restartCommand). Versions are immutable folders; op=disable / enable / rollback switch
// between versions he already approved, op=remove forgets it (folders stay on disk).
// Rules checked here: index.ts + extension.json; .ts/.mjs/.js/.json/.md/.txt only, no symlinks, at most 200 files and
// 2 MB; imports only the SDK, node: builtins and its own files; no web/; not one of the repository's extensions.
import {spawn} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {dirname, join, relative, resolve} from 'node:path';
import {db, event, now, root} from '../store.ts';
import {AGENT, OWNER, profile} from '../profile.mjs';
import {EXTENSION_PROPOSE, ownerApproved, ownerSpoke} from '../access/index.ts';
import {requireApproval} from '../access/approvals.ts';
import {workspaceOf, writeFileIn} from '../container/files.ts';
import {enqueue} from '../conversation/collab.ts';
import {extensions, needsRestart, readExtension, swapExtension, toolNames} from '../extensions.ts';
import {INSTALL_ROOT, fingerprint, installedExtensions, saveInstalled, versionDir, walkFiles, type Version} from '../ext-store.ts';
import {ownTools, removeTool, saveTool} from './owntools.ts';
import {runTrial} from './trial.ts';
import {ownerInbox} from './desk.ts';
import {redact} from './ops.ts';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const APP_EXT = resolve('extensions');
const STAGE = join(root, 'extensions-staging');
const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const FILE_TYPES = /\.(ts|mjs|js|json|md|txt)$/;
const MAX_FILES = 200, MAX_BYTES = 2 * 1024 * 1024, HISTORY = 10;

/** The folder the task means: /workspace/… (its container view) or a path inside its workspace on the host. Symlinks on
 *  the way are resolved first, so a link in the workspace can't point the server at its own files. */
function sourceDir(t: any, path: string) {
 const ws = workspaceOf(t), p = String(path || '').trim();
 const abs = p.startsWith('/workspace/') || p === '/workspace' ? join(ws, p.slice('/workspace'.length)) : resolve(ws, p);
 const missing = () => fail(`找不到这个文件夹：${p}（要在工作区 /workspace 里）`);
 if (!p || !existsSync(abs)) throw missing();
 const real = realpathSync(abs), rel = relative(realpathSync(ws), real);
 if (!rel || rel.startsWith('..') || !statSync(real).isDirectory()) throw missing();
 return real;
}

// Imports a self-installed extension may use: the SDK, node builtins, its own files.
const IMPORT = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
function checkImports(file: string, text: string, dir: string) {
 for (const m of text.matchAll(IMPORT)) {
  const spec = m[1] || m[2] || m[3];
  if (spec.startsWith('node:')) continue;
  if (spec === '../../core/sdk.ts' || spec === '../../core/sdk-base.ts') continue;
  if (spec.startsWith('.') && !relative(dir, resolve(dirname(join(dir, file)), spec)).startsWith('..')) continue;
  throw fail(`${file} 引用了 ${spec}：自装扩展只能用 SDK（../../core/sdk.ts）、node: 内置模块和自己目录里的文件`);
 }
}

/** Checks a folder and returns what the owner is asked to approve. */
function inspect(dir: string) {
 const files = walkFiles(dir);
 if (!files.includes('index.ts') || !files.includes('extension.json')) throw fail('扩展需要 index.ts 和 extension.json');
 if (files.length > MAX_FILES) throw fail(`文件太多（${files.length}，上限 ${MAX_FILES}）`);
 let bytes = 0;
 for (const f of files) {
  if (f.startsWith('web/') || f.startsWith('node_modules/')) throw fail(`自装扩展不能带 ${f.split('/')[0]}/（看板组件要随部署构建；依赖只能用 SDK 和 node 内置模块）`);
  if (!FILE_TYPES.test(f)) throw fail(`不允许的文件类型：${f}（只收 .ts .mjs .js .json .md .txt）`);
  const buf = readFileSync(join(dir, f));
  bytes += buf.length;
  const text = buf.toString('utf8');
  if (f.endsWith('.ts')) { try { stripTypeScriptTypes(text); } catch (e: any) { throw fail(`${f} 语法错误：${String(e.message).split('\n')[0]}`); } }
  if (/\.(ts|mjs|js)$/.test(f)) checkImports(f, text, dir);
 }
 if (bytes > MAX_BYTES) throw fail(`扩展太大（${Math.round(bytes / 1024)} KB，上限 2 MB）`);
 let manifest: any;
 try { manifest = JSON.parse(readFileSync(join(dir, 'extension.json'), 'utf8')); } catch { throw fail('extension.json 不是合法 JSON'); }
 if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version || ''))) throw fail('extension.json 要有 version（x.y.z）');
 const index = readFileSync(join(dir, 'index.ts'), 'utf8');
 // All of the extension's code, not only index.ts, so helper files are in the summary too.
 const code = files.filter(f => /\.(ts|mjs|js)$/.test(f)).map(f => readFileSync(join(dir, f), 'utf8')).join('\n');
 // Literal addresses and host paths, so the approval says where, not only "network" (what is built at run time isn't seen).
 const uniq = (re: RegExp, g = 1) => [...new Set([...code.matchAll(re)].map(m => m[g]))];
 const hosts = [...uniq(/\b(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?)/gi), ...uniq(/['"`/]((?:\d{1,3}\.){3}\d{1,3}(?::\d+)?)\b/g)].slice(0, 16);
 const paths = uniq(/['"`](\/(?:srv|etc|opt|root|home|var|run|tmp|proc|dev)\/[^'"`\s$]{0,80})/g).slice(0, 8);
 const secrets = [...new Set([...code.matchAll(/\bsecret\(\s*['"`]([a-z0-9-]+)/g)].map(m => m[1]))];
 // What the owner should look at: the reach of the code, read off its own text (a summary, not a guarantee).
 const names = (re: RegExp) => [...new Set([...index.matchAll(re)].map(m => m[1]))].slice(0, 12);
 const reach = [
  /\bcredential\(|saveCredential\(/.test(code) && '读写任意凭据',
  secrets.length && `读凭据 ${secrets.join('、')}`,
  /\bdb\.(exec|prepare)\(/.test(code) && '直接读写数据库',
  /\bfetch\(|node:https?|node:net/.test(code) && '访问网络',
  /node:(net|tls|dgram|dns|http2)\b|\bWebSocket\b/.test(code) && '直接开网络连接',
  /process\.env/.test(code) && '读环境变量',
  /node:child_process/.test(code) && '运行外部程序',
  /node:fs/.test(code) && '读写文件',
  /\broutes\s*[:(]/.test(code) && '注册 HTTP 路由',
  /\btaskCreate\(/.test(code) && '创建任务',
  /\benqueue\(/.test(code) && '发消息',
 ].filter(Boolean) as string[];
 return {files, bytes, sha256: fingerprint(dir, files), manifest, hosts, paths, tools: names(/['"]?([a-z][a-z0-9_]{2,40})['"]?\s*:\s*\{\s*description/g), reach};
}

/** <data>/ext/core → the app's core, so an installed extension imports the SDK by the same relative path. */
function linkCore() {
 mkdirSync(INSTALL_ROOT, {recursive: true});
 const link = join(INSTALL_ROOT, 'core'), target = resolve('core');
 try { if (readlinkSync(link) === target) return; rmSync(link, {force: true}); } catch {}
 symlinkSync(target, link);
}

/** Restarts the service once this request has answered (restart-safe waits for work that would not survive it). */
function restartSoon() {
 // The default script runs through bash (no exec bit needed) and gets this service's data root, app and unit: a
 // transient systemd unit starts with PID 1's environment, not ours.
 const command = profile.ops.restartCommand || `/bin/bash ${JSON.stringify(resolve('deploy', 'restart-safe.sh'))}`;
 const env = [`HERALD_DATA=${root}`, `HERALD_APP=${resolve('.')}`, `HERALD_SERVICE=${process.env.HERALD_SERVICE || 'herald'}`].map(e => `--setenv=${e}`);
 const p = spawn('systemd-run', ['--no-block', '--collect', '--unit', `herald-ext-restart-${Date.now()}`, ...env, '/bin/bash', '-c', `sleep 5; ${command}`], {detached: true, stdio: 'ignore'});
 p.on('error', () => event('error', `扩展已装好，但没能安排重启（systemd-run 失败），需要手动重启 ${AGENT}`));
 p.unref();
}

/** A private copy of the folder: what is checked, tried, approved and installed can't change under the task's hands. */
async function staged<T>(t: any, b: any, use: (dir: string, name: string, info: ReturnType<typeof inspect>) => Promise<T>): Promise<T> {
 const src = sourceDir(t, b.path), name = String(b.name || src.split('/').pop());
 if (!NAME.test(name)) throw fail('扩展名只能是小写字母、数字和连字符，2~31 个字符，字母开头');
 if (existsSync(join(APP_EXT, name))) throw fail(`${name} 是仓库里的扩展，不能被自装扩展覆盖；换个名字`, 409);
 const base = join(STAGE, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`), dir = join(base, name);
 mkdirSync(base, {recursive: true});
 try {
  cpSync(src, dir, {recursive: true, verbatimSymlinks: true});
  const info = inspect(dir);
  if (info.manifest.name !== name) throw fail(`extension.json 的 name（${info.manifest.name}）要和文件夹名 ${name} 一致`);
  if (!info.manifest.description) throw fail('extension.json 要有 description');
  return await use(dir, name, info);
 } finally { rmSync(base, {recursive: true, force: true}); }
}

/** Puts a version of `name` (null: none) into the running service, or restarts it when that isn't possible. */
async function apply(name: string, dir: string | null) {
 const next = dir ? await readExtension(dir) : null;
 const why = await swapExtension(name, next);
 if (why) { restartSoon(); return {hot: false, note: `${why}，${AGENT} 几秒后安全重启后生效（会等不能中断的工作做完）`}; }
 return {hot: true, note: next ? '已经生效，不用重启。新工具这个任务里用 echo \'{…}\' | herald-tool <工具名> 调，下一个任务起出现在工具清单里' : '已经停用，不用重启'};
}

// ---- op=api: the interfaces as they are in the running code
const DECL = (n: string) => new RegExp(`^export (?:async )?(?:function|const|interface|type|class|let) ${n}\\b`);
function apiList() {
 const sdk = readFileSync(resolve('core/sdk.ts'), 'utf8');
 const groups = [...sdk.matchAll(/^\/\/ ---- (.+)$|^export (?:type )?\{([^}]+)\}|^export (?:const|function|async function) (\w+)/gm)];
 const out: Record<string, string[]> = {};
 let g = '其他';
 for (const m of groups) {
  if (m[1]) g = m[1];
  else (out[g] ||= []).push(...(m[2] ? m[2].split(',').map(x => x.trim().split(/\s+as\s+/).pop()!).filter(Boolean) : [m[3]]));
 }
 return out;
}
function apiOf(name: string) {
 const known = new Set(Object.values(apiList()).flat());
 if (!known.has(name)) throw fail(`SDK 没有导出 ${name}；不带 name 看全部`, 404);
 const files = (d: string): string[] => readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : /\.(ts|mjs)$/.test(e.name) ? [join(d, e.name)] : []);
 for (const f of files(resolve('core'))) {
  const lines = readFileSync(f, 'utf8').split('\n'), i = lines.findIndex(l => DECL(name).test(l));
  if (i < 0) continue;
  let from = i;
  while (from > 0 && i - from < 25 && /^(\/\/|\/\*\*| \*)/.test(lines[from - 1])) from--;
  // A type or interface whole; of a function only its signature.
  let to = i;
  if (/^export (interface|type)/.test(lines[i]) && !/[;}]\s*$/.test(lines[i])) while (to < lines.length - 1 && to - i < 140 && !/^\}/.test(lines[to])) to++;
  return {name, file: relative(resolve('.'), f), line: i + 1, declaration: lines.slice(from, to + 1).join('\n').slice(0, 14000)};
 }
 throw fail(`没找到 ${name} 的声明`, 404);
}

/** op=source: the files of an installed version, copied into the task's workspace to be changed. */
function sourceTo(t: any, list: ReturnType<typeof installedExtensions>, b: any) {
 const name = String(b.name || ''), x = list[name];
 if (!x) throw fail(`${name} 不是自装扩展（已装的：${Object.keys(list).join('、') || '无'}）`, 404);
 const v = b.version ? [x, ...(x.history || [])].find(h => h.version === String(b.version) || h.sha256.startsWith(String(b.version))) : x;
 if (!v) throw fail(`没有这个版本；有：${[x, ...(x.history || [])].map(h => `${h.version}（${h.sha256.slice(0, 8)}）`).join('、')}`, 404);
 const dir = versionDir(name, v), ws = workspaceOf(t), rel = join('extensions', name);
 if (existsSync(join(ws, rel))) throw fail(`/workspace/${rel} 已经存在，可能是没装完的修改：先看它，要重新拿就先把它改名`, 409);
 if (fingerprint(dir) !== v.sha256) throw fail('这个版本的文件和批准时的指纹不一致，不能拿来改', 409);
 const files = walkFiles(dir);
 for (const f of files) writeFileIn(ws, join(rel, f), readFileSync(join(dir, f)));
 return {ok: true, name, version: v.version, path: `/workspace/${rel}`, files, note: '改完提高 extension.json 的 version，再 check、try、install'};
}

const OPS = 'list / source / api / check / try / install / enable / disable / rollback / remove / logs / tool_save / tool_list / tool_remove';
export async function extensionAction(w: any, b: any) {
 const t = w.task, op = String(b.op || 'list');
 // policy.ts says the same; kept here so no other route to this function can widen it.
 if (!ownerSpoke(t) && !(ownerApproved(t) && EXTENSION_PROPOSE.includes(op))) throw fail('只有本人自己发起的任务能管理扩展', 403);
 const notify = (m: string) => { enqueue(ownerInbox(), m, {kind: 'notice', taskId: t.id}); };
 if (op === 'tool_list') return {tools: ownTools(t.space_id)};
 if (op === 'tool_save') return saveTool(t, sourceDir(t, b.path), notify);
 if (op === 'tool_remove') return removeTool(t, b.name);
 if (op === 'api') return b.name ? apiOf(String(b.name)) : {exports: apiList(), tools: toolNames(), how: '带 name 看某个导出的声明，如 HeraldExtension、ExtensionTool、taskCreate'};

 const list = installedExtensions();
 if (op === 'list') return {
  installed: Object.fromEntries(Object.entries(list).map(([n, x]) => {
   const live = extensions.find(e => e.name === n);
   return [n, {version: x.version, running: live ? live.manifest.version : null, ...(x.off ? {off: x.off} : live ? {} : {off: '没有加载成功，看 op=logs'}), hotReload: live ? needsRestart(live, true) || '可以' : undefined,
    tools: Object.keys(live?.tools || {}), status: (() => { try { return live?.status?.(); } catch (e: any) { return [String(e?.message)]; } })(), olderVersions: (x.history || []).map(h => `${h.version}（${h.sha256.slice(0, 8)}）`)}];
  })),
  repository: existsSync(APP_EXT) ? readdirSync(APP_EXT).filter(n => existsSync(join(APP_EXT, n, 'index.ts'))) : [],
  ownTools: ownTools(t.space_id).map(x => x.name),
 };
 if (op === 'logs') {
  const name = String(b.name || '');
  if (!list[name]) throw fail(`${name} 不是自装扩展`, 404);
  return {name, lines: await extensionLogs(name)};
 }
 if (op === 'source') return sourceTo(t, list, b);
 if (op === 'check') return staged(t, b, async (_d, name, i) => ({ok: true, name, version: i.manifest.version, sha256: i.sha256.slice(0, 16), files: i.files, reach: i.reach, hosts: i.hosts, paths: i.paths, tools: i.tools, note: '通过安装检查。再用 op=try 在沙箱里跑一遍'}));
 if (op === 'try') return staged(t, b, async (dir, name) => {
  // Readable for the sandbox's user (the service's umask is 077).
  const open = (d: string) => { chmodSync(d, 0o755); for (const n of readdirSync(d)) { const f = join(d, n); if (statSync(f).isDirectory()) open(f); else chmodSync(f, 0o644); } };
  open(dir);
  return runTrial(name, dir, {secrets: b.secrets, mock: Array.isArray(b.mock) ? b.mock : undefined, call: b.tool ? {tool: String(b.tool), args: b.args || {}} : undefined, start: b.start === true});
 });
 if (op === 'disable' || op === 'enable' || op === 'rollback' || op === 'remove') {
  const name = String(b.name || ''), x = list[name];
  if (!x) throw fail(`${name} 不是自装扩展（仓库里的扩展随部署管理）`, 404);
  if (op === 'rollback') {
   const h = (x.history || []).find(v => b.version ? v.version === String(b.version) || v.sha256.startsWith(String(b.version)) : true);
   if (!h) throw fail('没有可以退回的旧版本', 404);
   if (fingerprint(versionDir(name, h)) !== h.sha256) throw fail('旧版本的文件和批准时不一致，不能启用', 409);
   const {history = [], off: _o, boots: _b, ...cur} = x;
   list[name] = {...h, history: [cur as Version, ...history.filter(v => v !== h)].slice(0, HISTORY)};
  } else if (op === 'enable') {
   if (fingerprint(versionDir(name, x)) !== x.sha256) throw fail('文件和批准时的指纹不一致，不能启用', 409);
   delete x.off;
   x.boots = 0;
  } else if (op === 'disable') x.off = '本人停用';
  else delete list[name];
  // Loaded first: a version that can't be loaded leaves the list as it was.
  const on = list[name] && !list[name].off ? versionDir(name, list[name]) : null;
  const r = await apply(name, on);
  saveInstalled(list);
  event('config', `自装扩展 ${name}：${{disable: '停用', enable: '启用', rollback: `退回 ${list[name]?.version}`, remove: '卸载'}[op]}`, t.space_id, t.id);
  return {ok: true, name, ...(list[name] ? {version: list[name].version} : {}), ...r};
 }
 if (op !== 'install') throw fail(`op 只能是 ${OPS}`);
 // Code the agent wrote runs inside the service once installed: off unless the deployment turns it on (profile selfInstall).
 if ((profile as any).selfInstall !== true) throw fail(`这个部署没有开启自装扩展（profile 的 selfInstall）；可以用 op=tool_save 写在容器里跑的小工具，或把扩展交给${OWNER}手动安装`, 403);
 return staged(t, b, async (stage, name, info) => {
  const x = list[name];
  if (x?.sha256 === info.sha256 && !x.off) return {ok: true, installed: name, version: x.version, note: '这一份已经装着'};
  let o: any = {}; try { o = JSON.parse(t.origin || '{}'); } catch {}
  const summary = [
   ...(ownerSpoke(t) ? [] : [`来自${o.senderName || o.senderId || '别人'}的请求，你批准过这条请求（任务 ${t.id.slice(0, 8)}）；改法是按对方的要求写的，这里批准的是代码本身`]),
   `安装扩展 ${name} ${info.manifest.version}（${x ? `更新，现有 ${x.version}` : '新装'}）：${String(info.manifest.description || '').slice(0, 200)}`,
   `代码会在 ${AGENT} 服务进程里运行。能力：${info.reach.join('、') || '无特别'}${info.tools.length ? `；工具：${info.tools.join('、')}` : ''}`,
   ...(info.hosts.length ? [`代码里写明的地址：${info.hosts.join('、')}`] : []), ...(info.paths.length ? [`代码里写明的服务器路径：${info.paths.join('、')}`] : []),
   `${info.files.length} 个文件，${Math.round(info.bytes / 1024)} KB：${info.files.slice(0, 15).join(' ')}${info.files.length > 15 ? ' …' : ''}`,
   `以上是从代码里扫出来的，运行时拼出来的地址和路径扫不到。指纹 ${info.sha256.slice(0, 16)}（文件再改就要重新批准）。`,
  ].join('\n');
  const approval = await requireApproval(t, 'extension.install', info.sha256, summary, 15 * 60e3, {anyTask: true});
  try {
   linkCore();
   const v: Version = {version: info.manifest.version, sha256: info.sha256, installed: now(), task: t.id, approval};
   const dir = versionDir(name, v);
   if (!existsSync(dir)) { mkdirSync(dirname(dir), {recursive: true}); cpSync(stage, dir, {recursive: true}); }
   if (fingerprint(dir) !== info.sha256) throw new Error('写入的文件和批准的不一致');
   const r = await apply(name, dir);
   // Read again: the list may have changed while he was deciding.
   const cur = installedExtensions(), was = cur[name];
   const {history = [], off: _o, boots: _b, ...old} = was || {} as any;
   cur[name] = {...v, history: was ? [old, ...history].slice(0, HISTORY) : []};
   saveInstalled(cur);
   event('config', `本人批准（${approval}）安装扩展 ${name} ${v.version}${r.hot ? '，已热加载' : `，${AGENT} 将重启`}`, t.space_id, t.id);
   return {ok: true, installed: name, version: v.version, ...r};
  } catch (e: any) {
   // His approval stands for these exact files: keep it usable for the next attempt.
   const restored = db.prepare(`UPDATE op_approvals SET status='approved' WHERE id=? AND status='used'
    AND EXISTS (SELECT 1 FROM tasks WHERE id=op_approvals.task_id AND status NOT IN ('cancelled','paused'))
    AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND status='running' AND attempts=?)`).run(approval, t.id, t.attempts);
   if (!restored.changes) throw fail('安装失败，原任务或批准已经结束', 409);
   throw fail(`已批准（${approval}），但安装失败：${String(e?.message || e).slice(0, 300)}。批准仍有效，修好后用同样的文件再 install 一次`, 500);
  }
 });
}

/** The service's journal lines of one extension (its console output carries [name]). */
function extensionLogs(name: string): Promise<string[]> {
 return new Promise(done => {
  const p = spawn('journalctl', ['-u', process.env.HERALD_SERVICE || 'herald', '--since', '-24h', '--no-pager', '-o', 'short-iso', '-g', `\\[(extension )?${name}\\]`, '-n', '60'], {stdio: ['ignore', 'pipe', 'ignore']});
  let out = '';
  p.stdout.on('data', d => { if (out.length < 40000) out += d; });
  p.on('error', () => done(['读不到日志']));
  p.on('close', () => done(redact(out).split('\n').filter(Boolean).map(l => l.slice(0, 300))));
 });
}
