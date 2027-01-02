// Knowledge library Git versioning, process-safe edit lock, crash recovery journal, and container file permissions.
import {type Stats, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, copyFileSync, constants, renameSync, rmSync, unlinkSync, chownSync, chmodSync} from 'node:fs';
import {join, dirname, relative} from 'node:path';
import {spawnSync, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {AGENT} from '../../profile.mjs';
import {db, root, event, getSetting, setSetting} from '../../store.ts';
import {httpError} from './fts.ts';

const execFileAsync = promisify(execFile);

export const libRoot = join(root, 'library');

// Library files are owned root:CONTAINER_GID so task containers (uid/gid 10001) can read them through the group bit.
const CONTAINER_GID = 10001;
const GIT_TIMEOUT_MS = 20000;

export const editDir = join(root, 'control', 'kb-edit');
export const manifest = join(editDir, 'manifest.json');
export type FileEdit = {id: string, files: {path: string, existed: boolean}[]};
export type ChangeFile = (path: string, content: string | Buffer | null) => void;
const editTemp = (path: string, id: string) => join(dirname(path), '.kb-' + id + '.tmp');

const lockPath = join(root, 'control', 'kb-lock.sqlite');
const libraryLock = new DatabaseSync(lockPath);
libraryLock.exec('PRAGMA busy_timeout=60000');

export function locked<T>(connection: DatabaseSync, run: () => T) {
 connection.exec('BEGIN IMMEDIATE');
 try {
  const result = run();
  connection.exec('COMMIT');
  return result;
 } catch (error) {
  connection.exec('ROLLBACK');
  throw error;
 }
}

export function updateLibrary<T>(run: () => T) {
 return locked(libraryLock, () => {
  setSetting('kbBackupGeneration', randomUUID());
  return run();
 });
}

export function git(...args: string[]) {
 return spawnSync('git', ['-C', libRoot, ...args], {stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: GIT_TIMEOUT_MS});
}

const syncPaths = ['--', '.', ':(exclude,glob)**/.kb-*.tmp', ':(exclude,glob)**/.kb-library-id'];

// The expensive clean-tree check can run alongside readers. Only the final, locked phase
// may write the shared index or create a revision.
export async function revisionPending() {
 try {
  const {stdout} = await execFileAsync('git', ['--no-optional-locks', '-C', libRoot, 'status', '--porcelain', '-z', ...syncPaths],
   {encoding: 'utf8', timeout: GIT_TIMEOUT_MS});
  return !!stdout;
 } catch {
  return true; // Fall back to normal staging and its error reporting.
 }
}

export function needsSharing(st: Stats) {
 const wrongOwner = process.getuid?.() === 0 && (st.uid !== 0 || st.gid !== CONTAINER_GID);
 return wrongOwner || (st.mode & 0o7777) !== (st.isDirectory() ? 0o750 : 0o640);
}

export function sharePath(path: string) {
 const st = lstatSync(path, {throwIfNoEntry: false});
 if (!st || (!st.isDirectory() && !st.isFile()) || !needsSharing(st)) return;
 const mode = st.isDirectory() ? 0o750 : 0o640;
 if (st.uid !== 0 || st.gid !== CONTAINER_GID) {
  try { chownSync(path, 0, CONTAINER_GID); } catch {}
 }
 if ((st.mode & 0o7777) !== mode) {
  try { chmodSync(path, mode); } catch {}
 }
}

export function shareEditedPaths(paths: string[]) {
 const touched = new Set<string>();
 for (const path of paths) {
  for (let rel = path; rel !== '.' && !touched.has(rel); rel = dirname(rel)) touched.add(rel);
 }
 for (const rel of touched) sharePath(join(libRoot, rel));
}

// A read-only mount must not invalidate an in-progress scan. Recovery and initialization,
// unlike a routine marker check, do change the set of files a backup may have seen.
export function prepareLibrary(scopes: string[]): string | null {
 return locked(libraryLock, () => {
  if (existsSync(editDir)) {
   setSetting('kbBackupGeneration', randomUUID());
   if (!recoverEdit()) return null;
  }
  ensure(scopes);
  return getSetting('kbBackupGeneration', '');
 });
}

/** A fully committed edit leaves no manifest, but it always changes this generation. */
export function publishScan(generation: string, publish: () => void) {
 locked(libraryLock, () => {
  if (getSetting('kbBackupGeneration', '') !== generation) return;
  setSetting('kbBackupGeneration', randomUUID());
  publish();
 });
}

export function ensure(requiredScopes: string[]) {
 const known = getSetting('kbStoreId');
 const identity = known || randomUUID();
 const newMarkers: string[] = [];
 for (const scope of requiredScopes) {
  const marker = join(libRoot, scope, '.kb-library-id');
  if (known && existsSync(marker) && readFileSync(marker, 'utf8') === identity) continue;
  const entries = db.prepare('SELECT path FROM documents WHERE space_id=? AND path IS NOT NULL').iterate(scope);
  let indexed = false, found = false;
  for (const row of entries) {
   indexed = true;
   if (existsSync(join(libRoot, String(row.path)))) { found = true; break; }
  }
  if (indexed && !found) throw new Error(`知识库 library/${scope} 缺失或为空，数据库仍有资料索引。请先从备份恢复 library/；索引已保留。`);
  newMarkers.push(marker);
 }
 if (known && !newMarkers.length && existsSync(join(libRoot, '.git'))) return;
 setSetting('kbBackupGeneration', randomUUID());
 mkdirSync(libRoot, {recursive: true, mode: 0o755});
 if (!existsSync(join(libRoot, '.git'))) {
  git('init', '-q');
  git('config', 'user.name', AGENT);
  git('config', 'user.email', 'herald@localhost');
  writeFileSync(join(libRoot, '.gitignore'), '*/INDEX.md\n');
 }
 for (const marker of newMarkers) {
  mkdirSync(dirname(marker), {recursive: true, mode: 0o750});
  writeFileSync(marker, identity, {mode: 0o600});
 }
 if (!known) setSetting('kbStoreId', identity);
}

function backupGeneration() {
 const probe = new DatabaseSync(lockPath);
 try {
  probe.exec('PRAGMA busy_timeout=0');
  return locked(probe, () => {
   if (existsSync(manifest)) {
    const edit: FileEdit = JSON.parse(readFileSync(manifest, 'utf8'));
    if (edit.id !== getSetting('kbEditCommitted')) throw httpError('知识库有中断的写入，待恢复后请重试备份', 409);
   }
   return getSetting('kbBackupGeneration', '');
  });
 } catch (e: any) {
  if (e.errcode === 5 || e.errcode === 6) throw httpError('知识库正在写入，请稍后重新备份', 409);
  throw e;
 } finally { probe.close(); }
}

export function verifyLibraryBackup() {
 const before = backupGeneration();
 return () => {
  if (backupGeneration() !== before) throw httpError('备份期间知识库发生变更，本次文件归档已取消，请重试', 409);
 };
}

export function recordRevision(message: string, touched?: string[]) {
 const pending = (action: string) => {
  if (getSetting('kbGitError') !== action) {
   setSetting('kbGitError', action);
   event('error', `知识库 Git ${action} 失败，资料仍在，下一次同步将重试`);
  }
  return false;
 };
 if (touched) {
  const paths = [...touched, '.gitignore'];
  const list = git('--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths);
  if (list.status !== 0) return pending('ls-files');
  const staged = list.stdout.split('\0').filter(Boolean);
  if (staged.length && git('update-index', '--add', '--remove', '--', ...staged).status !== 0) return pending('update-index');
 } else if (git('add', '-A', ...syncPaths).status !== 0) {
  return pending('add');
 }
 if (git('commit', '-q', '-m', message.slice(0, 200)).status !== 0 && git('diff', '--cached', '--quiet').status !== 0) {
  return pending('commit');
 }
 if (getSetting('kbGitError')) setSetting('kbGitError', null);
 return true;
}

export function recoverEdit() {
 if (!existsSync(editDir)) return true;
 if (existsSync(manifest)) {
  const edit: FileEdit = JSON.parse(readFileSync(manifest, 'utf8'));
  const committed = getSetting('kbEditCommitted') === edit.id;
  edit.files.forEach((f, i) => {
   const path = join(libRoot, f.path), tmp = editTemp(path, edit.id);
   if (!committed) {
    if (f.existed) {
     copyFileSync(join(editDir, String(i)), tmp, constants.COPYFILE_FICLONE);
     renameSync(tmp, path);
    } else rmSync(path, {force: true});
   }
   rmSync(tmp, {force: true});
  });
  const touched = edit.files.map(f => f.path);
  shareEditedPaths(touched);
  if (committed && !recordRevision(getSetting('kbEditMessage', 'sync'), touched)) return false;
  unlinkSync(manifest);
 }
 rmSync(editDir, {recursive: true, force: true});
 return true;
}

export function editLibrary<T>(requiredScopes: string[], apply: (change: ChangeFile) => {result: T, message: string}) {
 return updateLibrary(() => {
  if (!recoverEdit()) throw httpError('上一笔资料已保存，Git 历史仍待补记，请修复知识库 Git 后重试', 503);
  ensure(requiredScopes);
  try {
   return locked(db, () => {
    const edit: FileEdit = {id: randomUUID(), files: []};
    const change: ChangeFile = (path, content) => {
     mkdirSync(dirname(path), {recursive: true});
     const rel = relative(libRoot, path);
     if (!edit.files.some(f => f.path === rel)) {
      mkdirSync(editDir, {recursive: true, mode: 0o700});
      const existed = existsSync(path);
      if (existed) copyFileSync(path, join(editDir, String(edit.files.length)), constants.COPYFILE_FICLONE);
      edit.files.push({path: rel, existed});
      writeFileSync(manifest + '.tmp', JSON.stringify(edit), {mode: 0o600});
      renameSync(manifest + '.tmp', manifest);
     }
     if (content === null) rmSync(path, {force: true});
     else {
      const tmp = editTemp(path, edit.id);
      writeFileSync(tmp, content, {mode: 0o640});
      renameSync(tmp, path);
     }
    };
    const {result, message} = apply(change);
    if (edit.files.length) {
     setSetting('kbEditCommitted', edit.id);
     setSetting('kbEditMessage', message);
    }
    return result;
   });
  } finally {
   recoverEdit();
  }
 });
}
