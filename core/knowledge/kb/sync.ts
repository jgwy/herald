// Knowledge library disk-to-SQLite sync. Readers stage changes before taking the publication lock.
import {lstatSync, readdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import {extname, join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {db, getSetting, hash} from '../../store.ts';
import {libraryScopes} from '../../access/disclosure.ts';
import {indexContents, MAX_TEXT_FILE_BYTES, TEXT} from './fts.ts';
import {ensure, libRoot, locked, needsSharing, prepareLibrary, publishScan, recordRevision, recoverEdit, revisionPending, sharePath, updateLibrary} from './git.ts';
import {indexContent, indexFile} from './io.ts';

const indexedPath = (rel: string) => rel !== 'INDEX.md' && !rel.split('/').some(x => x.startsWith('.'));

function documents(scopes: string[]) {
 const rows = db.prepare('SELECT id,path,hash,space_id FROM documents WHERE path IS NOT NULL').all() as
  {id: string; path: string; hash: string | null; space_id: string}[];
 return new Map(rows.filter(r => scopes.includes(r.space_id)).map(r => [r.path, r]));
}

function prune(missing: ReturnType<typeof documents>) {
 if (!missing.size) return;
 const identity = getSetting('kbStoreId');
 for (const scope of new Set([...missing.values()].map(row => row.space_id))) {
  if (readFileSync(join(libRoot, scope, '.kb-library-id'), 'utf8') !== identity) {
   throw new Error(`知识库 library/${scope} 在扫描中被替换，已保留索引`);
  }
 }
 const remove = db.prepare('DELETE FROM documents WHERE id=? AND path=?');
 const removeFts = db.prepare('DELETE FROM kb_fts WHERE doc_id=?');
 for (const [path, row] of missing) {
  // A file can reappear after enumeration, for example during an external restore.
  if (lstatSync(join(libRoot, path), {throwIfNoEntry: false})) continue;
  if (remove.run(row.id, path).changes) removeFts.run(row.id);
 }
}

function writeContents(scope: string, text: string) {
 const tmp = join(libRoot, scope, `.kb-${randomUUID()}.tmp`);
 writeFileSync(tmp, text, {mode: 0o640, flag: 'wx'});
 sharePath(tmp);
 renameSync(tmp, join(libRoot, scope, 'INDEX.md'));
}

export function kbSync() {
 updateLibrary(() => {
  if (!recoverEdit()) return;
  const scopes = libraryScopes();
  ensure(scopes);
  const missing = documents(scopes);
  locked(db, () => {
   for (const scope of scopes) {
    const base = join(libRoot, scope);
    sharePath(base);
    for (const f of readdirSync(base, {withFileTypes: true, recursive: true})) {
     const path = join(f.parentPath, f.name);
     if (f.isFile() || f.isDirectory()) sharePath(path);
     const rel = path.slice(base.length + 1);
     if (!f.isFile() || !indexedPath(rel)) continue;
     missing.delete(`${scope}/${rel}`);
     indexFile(scope, rel);
    }
   }
   prune(missing);
  });
  for (const scope of scopes) writeContents(scope, indexContents(scope));
  recordRevision('sync');
 });
}

// Bound concurrent reads even on an initial import. SQLite's temporary store can spill
// changed text to disk; unchanged bodies never enter the staging table.
const READ_BATCH = 8;
async function scan(scopes: string[], generation: string, staging: DatabaseSync) {
 const missing = documents(scopes);
 const repair = new Set<string>();
 const contents = new Map<string, string>();
 const stage = staging.prepare('INSERT INTO changes VALUES(?,?,?,?)');
 let changed = false;

 async function read(scope: string, path: string, rel: string) {
  const st = await fs.lstat(path);
  if (!st.isFile() && !st.isDirectory()) throw new Error(`知识库文件类型在扫描期间发生变化：${path}`);
  const isDotFile = rel !== '' && rel.split('/').some(seg => seg.startsWith('.'));
  if (!isDotFile && needsSharing(st)) repair.add(path);
  if (!st.isFile()) return;
  if (rel === 'INDEX.md') {
   contents.set(scope, await fs.readFile(path, 'utf8'));
   return;
  }
  if (!indexedPath(rel)) return;
  const text = TEXT.has(extname(rel).toLowerCase()) && st.size <= MAX_TEXT_FILE_BYTES ? await fs.readFile(path, 'utf8') : '';
  const digest = hash(text || `${st.size}:${st.mtimeMs}`);
  const key = `${scope}/${rel}`;
  const old = missing.get(key);
  missing.delete(key);
  if (old?.hash === digest) return;
  stage.run(scope, rel, text, digest);
  changed = true;
 }

 for (const scope of scopes) {
  const base = join(libRoot, scope);
  await read(scope, base, '');
  const entries = await fs.readdir(base, {withFileTypes: true, recursive: true});
  for (let i = 0; i < entries.length; i += READ_BATCH) {
   // Wait for every reader before releasing its staging table, including on a read error.
   const results = await Promise.allSettled(entries.slice(i, i + READ_BATCH).map(f => {
    if (!f.isFile() && !f.isDirectory()) return;
    const path = join(f.parentPath, f.name);
    return read(scope, path, path.slice(base.length + 1));
   }));
   if (getSetting('kbBackupGeneration', '') !== generation) return;
   for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
 }
 const revise = !!getSetting('kbGitError') || await revisionPending();
 const updateIndex = changed || !!missing.size;
 const toc = new Map<string, string>();
 if (!updateIndex) {
  for (const scope of scopes) toc.set(scope, indexContents(scope));
  if (!revise && !repair.size && scopes.every(s => contents.get(s) === toc.get(s))) return;
 }

 publishScan(generation, () => {
  if (updateIndex) {
   locked(db, () => {
    for (const row of staging.prepare('SELECT * FROM changes').iterate()) {
     indexContent(String(row.scope), String(row.rel), String(row.body), String(row.hash));
    }
    prune(missing);
   });
  }
  for (const path of repair) sharePath(path);
  for (const scope of scopes) {
   const text = updateIndex ? indexContents(scope) : toc.get(scope)!;
   if (text !== contents.get(scope)) writeContents(scope, text);
  }
  if (revise) recordRevision('sync');
 });
}

let activeScan: Promise<void> | undefined;

async function syncPass() {
 const scopes = libraryScopes();
 const generation = prepareLibrary(scopes);
 if (generation === null) return;
 // The control DB keeps TEMP tables entirely in memory. An unnamed, separate SQLite
 // database can spill large imports to a private temporary file, removed on close.
 const staging = new DatabaseSync('');
 try {
  staging.exec('CREATE TABLE changes(scope TEXT, rel TEXT, body TEXT, hash TEXT)');
  await scan(scopes, generation, staging);
 } finally {
  staging.close();
 }
}

/** Concurrent callers join one scan. No SQLite transaction or library lock spans an await. */
export function kbSyncAsync() {
 return activeScan ??= syncPass().finally(() => { activeScan = undefined; });
}
