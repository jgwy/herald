import {localeForOrigin, translate} from '../i18n/server.ts';
// Database snapshots and space file archives (with rotation and disk-space guards).
import {chmodSync, existsSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {db, event, now, root} from '../store.ts';
import {exec} from './scheduler.ts';
import {dataDirs} from '../extensions.ts';
import {backupFiles} from './backup-files.ts';
import {verifyLibraryBackup} from '../knowledge/kb.ts';

// File archives are large: a few of them can fill the disk, leave the tar half-written, skip the pruning after it and
// fail every task. Keep at most KEEP_ARCHIVES completed archives, never deleting the last good one before a new one lands.
const KEEP_ARCHIVES = 1;
// Database copies (.sqlite) are kept for this many snapshots.
const KEEP_DB_COPIES = 7;
// Rebuildable per-session clutter (venvs, package caches, browsers, Lean .lake/.elan) is most of the bulk and never needed back.
const ARCHIVE_EXCLUDES = [
 '.cache', 'node_modules', 'site-packages', '__pycache__', '.uvcache', 'uvcache', '.uvc', 'ms-playwright',
 '.lake', '.elan', 'pydeps-build', '.venv', 'venv', 'venv_*',
 '.ruff_cache', '.mypy_cache', '.pytest_cache', '.numba_cache', '.triton', '.ccache', '.sccache', '.gradle', '.deno',
];
// Guest workspaces are excluded from control backups.
const GUEST_ARCHIVE_EXCLUDES = ['--exclude=spaces/guest/workspace'];
// Of a session folder only its memory goes in: the small files at its top (notes, context, continuity, index, session
// state) and the record folders below. Everything else there is scratch a task made (home, work trees, clones,
// downloads, builds) under names nobody can list in advance.
export const SESSION_KEEP_DIRS = new Set(['trace', 'harness', 'codex']);
export const SESSION_FILE_MAX = 50 * 1024 * 1024;

export function sessionMemory(dir: string, rel: string): string[] {
 const out: string[] = [];
 for (const e of readdirSync(dir, {withFileTypes: true})) {
  const p = join(dir, e.name);
  if (e.isDirectory() && SESSION_KEEP_DIRS.has(e.name)) out.push(rel + '/' + e.name);
  else if (e.isFile() && statSync(p).size <= SESSION_FILE_MAX) out.push(rel + '/' + e.name);
 }
 return out;
}

export const freeBytes = () => {
 const s = statfsSync(root);
 return {free: s.bavail * s.bsize, total: s.blocks * s.bsize};
};

// The archive's entries: `spaces` is opened up so that sessions contribute only their memory; the rest as given.
function archiveEntries(paths: string[]): string[] {
 const out: string[] = [];
 for (const path of paths) {
  if (path !== 'spaces') { out.push(path); continue; }
  for (const space of readdirSync(join(root, 'spaces'), {withFileTypes: true})) {
   if (!space.isDirectory()) continue;
   for (const e of readdirSync(join(root, 'spaces', space.name), {withFileTypes: true})) {
    const rel = `spaces/${space.name}/${e.name}`;
    if (e.name !== 'sessions' || !e.isDirectory()) { out.push(rel); continue; }
    for (const s of readdirSync(join(root, rel), {withFileTypes: true})) {
     if (s.isDirectory()) out.push(...sessionMemory(join(root, rel, s.name), `${rel}/${s.name}`));
    }
   }
  }
 }
 return out;
}

// File backups can be skipped for several nights under disk pressure. Keep
// their matching database inside the retention budget until a new pair lands.
export function pruneSnapshots(dir:string,name:string) {
 const entries=readdirSync(dir);
 const archives=entries.filter(f=>f.endsWith('.tar.gz') && f!==name+'.tar.gz').sort().reverse();
 const keep=new Set(archives.slice(0,KEEP_ARCHIVES).map(f=>f.slice(0,-7)+'.sqlite'));
 keep.add(name+'.sqlite');
 for (const file of entries.filter(f=>f.endsWith('.sqlite')).sort().reverse()) {
  if (keep.has(file)) continue;
  if (keep.size<KEEP_DB_COPIES) keep.add(file);
  else unlinkSync(join(dir,file));
 }
 for (const file of entries.filter(f=>f.endsWith('.tar.gz.partial'))) unlinkSync(join(dir,file));
 for (const file of archives.slice(KEEP_ARCHIVES)) unlinkSync(join(dir,file));
 return archives;
}

export async function snapshot(label = now().replace(/[:.]/g, '-')) {
 const dir = join(root, 'snapshots');
 const {backup} = await import('node:sqlite');
 // Keep a previous completed pair intact if retrying its label after an interrupted service restart.
 let name = 'herald-' + label;
 if (existsSync(join(dir, name + '.tar.gz'))) name += '-' + now().replace(/[:.]/g, '-');
 const file = join(dir, name + '.sqlite');
 const verifyLibrary = verifyLibraryBackup();
 await backup(db, file);
 const archives = pruneSnapshots(dir, name);
 const last = archives[0] ? statSync(join(dir, archives[0])).size : 0;
 const {free, total} = freeBytes();
 const need = last * 1.3 + Math.max(10e9, total * 0.05);
 if (free < need) {
  const msg = translate(localeForOrigin({isOwner:true, isPrivate:true}), "Archive skipped. Only {first} GB available. The archive needs about {second} GB plus free space. Database snapshot saved.", "空间资料归档已跳过：磁盘剩余 {first} GB，不够写一份约 {second} GB 的归档并留出余量（数据库快照已完成）", {first: (free / 1e9).toFixed(0), second: (last / 1e9).toFixed(0)});
  event('error', msg);
  return {ok: false, error: msg};
 }
 const out = join(dir, name + '.tar.gz'), tmp = out + '.partial', list = out + '.list';
 // pigz -p 2 keeps the .tar.gz format but finishes in a fraction of gzip's single-core half hour; nice/ionice keep the
 // service and tasks responsive meanwhile (otherwise it loads CPU and disk for a long stretch every night).
 try {
  const excludes = [...ARCHIVE_EXCLUDES.map(x => '--exclude=spaces/*/' + x), '--exclude=spaces/*/sessions/*/codex/.tmp', ...GUEST_ARCHIVE_EXCLUDES];
  writeFileSync(list, archiveEntries(backupFiles(root, dataDirs())).join('\0'), {mode: 0o600});
  await exec('nice', ['-n', '15', 'ionice', '-c3', 'tar', '--use-compress-program=pigz -p 2', '-cf', tmp, ...excludes, '-C', root, '--null', '-T', list], {maxBuffer: 1024 * 1024});
  verifyLibrary();
  chmodSync(tmp, 0o600);
  renameSync(tmp, out);
  for (const f of readdirSync(dir).filter(f => f.endsWith('.tar.gz')).sort().reverse().slice(KEEP_ARCHIVES)) unlinkSync(join(dir, f));
 } catch (e) {
  if (existsSync(tmp)) unlinkSync(tmp);
  throw e;
 } finally {
  if (existsSync(list)) unlinkSync(list);
 }
 event('backup', translate(localeForOrigin({isOwner:true, isPrivate:true}), "Workspace files and the control database were backed up consistently.", "空间资料与控制数据库一致性快照已完成"));
 return {ok: true};
}
