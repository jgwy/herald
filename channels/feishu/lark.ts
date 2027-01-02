// lark-cli runner: every Feishu CLI command Herald runs goes through runLark, one at a time per space (in-process queue
// plus a cross-process lock directory). Each run gets a fresh CLI home in /dev/shm rebuilt from the saved login
// (credential feishu_cli), and the home is saved back afterwards (refreshed tokens) — never the app secret in a result.
//
// Entry points: runLark(space, args, outDir?, inputs?, opts?) and larkDownload (downloads copied into a session's downloads/).
import {t as tr} from '../../core/sdk.ts';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, writeFile, readdir, rm, chown} from 'node:fs/promises';
import {join, relative, basename} from 'node:path';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {instanceShmDir} from '../../core/sdk-base.ts';
import {db, credential, seal, hash, now, event, root, writeFileIn, TZ} from '../../core/sdk.ts';
const queues = new Map<string, Promise<any>>();
const MB = 1024 * 1024;
/** uid/gid of the worker user inside task containers (owner of downloaded files). */
const WORKER_UID = 10001;
/** Cross-process lock: polled every 500 ms, given up after ~600 tries (5 min); a lock older than 10 minutes is stale. */
const LOCK_POLL_MS = 500, LOCK_TRIES = 600, LOCK_STALE_MS = 600000;
/** Limits: CLI stdout, stderr kept, a CLI-home file saved back, a downloaded file handed over. */
const MAX_STDOUT = 4 * MB, MAX_STDERR = 128 * 1024, MAX_HOME_FILE = 4 * MB, MAX_DOWNLOAD = 50 * MB;

// Serialize login updates per workspace across processes. Locks expire after ten minutes.
async function crossLock<T>(space: string, fn: () => Promise<T>): Promise<T> {
 const dir = join(root, 'control', `lark-${space}.lock`);
 for (let i = 0; ; i++) {
  try { await mkdir(dir); break; }
  catch {
   try {
    const {mtimeMs} = await import('node:fs').then(m => m.statSync(dir));
    if (Date.now() - mtimeMs > LOCK_STALE_MS) { await rm(dir, {recursive: true, force: true}); continue; }
   } catch { continue; }
   if (i > LOCK_TRIES) throw Object.assign(new Error(tr('Feishu CLI is in use by another process.','飞书 CLI 正被另一个进程占用')), {statusCode: 409});
   await new Promise(r => setTimeout(r, LOCK_POLL_MS));
  }
 }
 try { return await fn(); }
 finally { await rm(dir, {recursive: true, force: true}).catch(() => {}); }
}
/** Runs fn after every earlier call for this space has finished (and under the cross-process lock). */
async function serial<T>(space: string, fn: () => Promise<T>): Promise<T> {
 const prev = queues.get(space) || Promise.resolve();
 const next = prev.catch(() => {}).then(() => crossLock(space, fn));
 queues.set(space, next);
 try { return await next; }
 finally { if (queues.get(space) === next) queues.delete(space); }
}
/** Runs lark-cli with `home` as its HOME; resolves with the exit code, parsed stdout (or {output}) and stderr's tail. */
async function command(args: string[], home: string, input?: string, cwd = home, timeoutMs = 120000) {
 return new Promise<any>((resolve, reject) => {
  const env = {
   PATH: process.env.PATH, TZ, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
   LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
  };
  const p = spawn('/opt/herald/worker/node_modules/.bin/lark-cli', args, {cwd, env, stdio: ['pipe', 'pipe', 'pipe']});
  let stdout = '', stderr = '';
  const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
  p.stdin.end(input || '');
  p.stdout.on('data', b => { stdout += b; if (stdout.length > MAX_STDOUT) p.kill('SIGTERM'); });
  p.stderr.on('data', b => { stderr = (stderr + b).slice(-MAX_STDERR); });
  p.on('error', reject);
  p.on('close', code => {
   clearTimeout(timer);
   let data: any;
   try { data = JSON.parse(stdout); } catch { data = {output: stdout}; }
   resolve({code, data, stderr});
  });
 });
}
/** Writes the saved CLI home's files into `dir` (skipping paths that would leave it). */
async function restoreHome(dir: string, files: Record<string, any>) {
 for (const [path, content] of Object.entries(files)) {
  if (path.includes('..') || path.startsWith('/')) continue;
  await mkdir(join(dir, path, '..'), {recursive: true, mode: 0o700});
  await writeFile(join(dir, path), Buffer.from(content as string, 'base64'), {mode: 0o600});
 }
}
/** The CLI home's files (base64, relative to `dir`), without .cache and files of 4 MB or more. */
async function homeFiles(dir: string) {
 const files: Record<string, string> = {};
 async function collect(path: string) {
  for (const f of await readdir(path, {withFileTypes: true})) {
   if (f.name === '.cache') continue;
   const p = join(path, f.name);
   if (f.isDirectory()) await collect(p);
   else if (f.isFile()) {
    const b = await readFile(p);
    if (b.length < MAX_HOME_FILE) files[relative(dir, p)] = b.toString('base64');
   }
  }
 }
 await collect(dir);
 return files;
}
/** Copies what the CLI wrote into its staging cwd (not the inputs placed there) into outDir; returns the copies' paths. */
async function handOver(qrDir: string, outDir: string, inputNames: Set<string>) {
 const saved: string[] = [];
 await mkdir(outDir, {recursive: true, mode: 0o750});
 await chown(outDir, WORKER_UID, WORKER_UID).catch(() => {});
 for (const f of await readdir(qrDir, {withFileTypes: true, recursive: true})) {
  if (!f.isFile() || (f.parentPath === qrDir && inputNames.has(f.name))) continue;
  const b = await readFile(join(f.parentPath, f.name));
  if (b.length > MAX_DOWNLOAD) continue;
  const target = join(outDir, f.name.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_'));
  await writeFile(target, b, {mode: 0o640});
  await chown(target, WORKER_UID, WORKER_UID).catch(() => {});
  saved.push(target);
 }
 return saved;
}

export async function runLark(space: string, args: string[], outDir?: string, inputs?: {path: string, name: string}[], opts?: {timeoutMs?: number}) {
 return serial(space, async () => {
  const c = credential(space, 'feishu');
  if (!c) throw Object.assign(new Error(tr('Configure a Feishu app for this workspace first.','该空间尚未配置飞书应用')), {statusCode: 409});
  const dir = await mkdtemp(instanceShmDir('lark-'));
  const qrcode = args[0] === 'auth' && args[1] === 'qrcode';
  // The CLI's working directory: QR codes, downloads and input files go there (not into the CLI home).
  const qrDir = qrcode ? await mkdtemp('/tmp/herald-lark-qr-') : outDir || inputs?.length ? await mkdtemp('/tmp/herald-lark-dl-') : null;
  const inputNames = new Set<string>();
  if (qrDir && inputs) {
   for (const f of inputs) {
    await writeFile(join(qrDir, f.name), await readFile(f.path), {mode: 0o600});
    inputNames.add(f.name);
   }
  }
  try {
   const saved = credential(space, 'feishu_cli');
   if (saved?.appId === c.appId) await restoreHome(dir, saved.files || {});
   if (!saved || saved.appId !== c.appId || saved.secretFingerprint !== hash(c.appSecret)) {
    const init = await command(['config', 'init', '--app-id', c.appId, '--app-secret-stdin', '--brand', 'feishu'], dir, c.appSecret + '\n');
    if (init.code !== 0) throw Object.assign(new Error(tr('Could not initialize Feishu CLI. Check your app settings.','飞书 CLI 初始化失败，请检查应用配置')), {statusCode: 409});
   }
   const result = await command(args, dir, undefined, qrDir || dir, opts?.timeoutMs);
   const files = await homeFiles(dir);
   // Never save back a CLI home without its config (a run that ends with only a lock file would overwrite the saved login).
   if (files['.lark-cli/config.json']) {
    db.prepare('INSERT INTO credentials VALUES(?,?,?,?) ON CONFLICT(space_id,kind) DO UPDATE SET value=excluded.value,updated=excluded.updated')
     .run(space, 'feishu_cli', seal({appId: c.appId, secretFingerprint: hash(c.appSecret), files}), now());
   }
   else event('auth', tr('Feishu CLI returned no configuration. Saved login retained ({command}).','飞书 CLI 运行后缺少配置文件，未覆盖已保存的登录（{command}）',{command:args.slice(0,2).join(' ')}), space);
   // Credentials are never part of a tool result, including echoed errors.
   // Downloads land in a staging cwd and are handed to the task as its own files; nothing else from the CLI home leaves this function.
   const saved_files: string[] = outDir && qrDir && result.code === 0 ? await handOver(qrDir, outDir, inputNames) : [];
   const qr = qrcode && result.code === 0 ? 'data:image/png;base64,' + (await readFile(join(qrDir || dir, 'qr.png'))).toString('base64') : undefined;
   const redact = (s: string) => s.split(c.appSecret).join('[redacted]');
   return {
    ok: result.code === 0, exitCode: result.code, qr,
    ...JSON.parse(redact(JSON.stringify(result.data))),
    ...(result.code ? {diagnostic: redact(result.stderr)} : {}),
    ...(outDir ? {savedFiles: saved_files} : {}),
   };
  } finally {
   await rm(dir, {recursive: true, force: true});
   if (qrDir) await rm(qrDir, {recursive: true, force: true});
  }
 });
}

// lark-cli downloads land in a private staging folder first and are then copied into the session's downloads/.
export async function larkDownload(space: string, args: string[], home: string) {
 const staging = join(root, 'control', 'staging');
 mkdirSync(staging, {recursive: true, mode: 0o700});
 const tmp = mkdtempSync(join(staging, 'dl-'));
 try {
  const r: any = await runLark(space, args, tmp);
  const files: string[] = [];
  for (const f of r?.savedFiles || []) {
   const name = basename(f);
   writeFileIn(home, 'downloads/' + name, readFileSync(f));
   files.push('/session/downloads/' + name);
  }
  if (r) delete r.savedFiles;
  return {r, files};
 } finally { rmSync(tmp, {recursive: true, force: true}); }
}
