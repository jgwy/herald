import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';

const dir = mkdtempSync(join(tmpdir(), 'herald-kb-sync-'));
process.env.HERALD_DATA = process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = process.env.HERALD_KEY = join(dir, 'key');
process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 2));

const {db} = await import('../core/store.ts');
const {kbWrite, kbRead, kbSearch, kbSyncAsync, libRoot, verifyLibraryBackup} = await import('../core/knowledge/kb.ts');
after(() => {
 db.close();
 rmSync(dir, {recursive: true, force: true});
});
const scope = 'private';
const pagePath = name => join(libRoot, scope, name);
const git = (...args) => execFileSync('git', ['-C', libRoot, ...args], {encoding: 'utf8'}).trim();
const history = id => db.prepare('SELECT body FROM document_versions WHERE id=? ORDER BY version').all(id).map(r => r.body);

test('a failed recursive walk or file read never publishes an incomplete snapshot', async t => {
 const page = kbWrite({scope, title: 'Alpha', path: 'alpha.md', body: 'original needle'});
 await kbSyncAsync();
 const before = git('rev-parse', 'HEAD');
 const toc = readFileSync(pagePath('INDEX.md'), 'utf8');
 writeFileSync(pagePath('alpha.md'), '# Changed externally');
 for (const [method, target] of [['readdir', join(libRoot, 'shared')], ['readFile', pagePath('alpha.md')]]) {
  const original = fs[method];
  const mock = t.mock.method(fs, method, async (path, ...args) => {
   if (path === target) throw new Error('simulated I/O failure');
   return original(path, ...args);
  });
  try {
   await assert.rejects(kbSyncAsync(), /simulated I\/O failure/);
  } finally {
   mock.mock.restore();
  }
  assert.equal(kbRead(scope, {id: page.id}).body, 'original needle');
  assert.deepEqual(history(page.id), ['original needle']);
  assert.ok(kbSearch(scope, 'needle').some(r => r.id === page.id));
  assert.equal(git('rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(pagePath('INDEX.md'), 'utf8'), toc);
 }
 await kbSyncAsync();
 assert.equal(kbRead(scope, {id: page.id}).body, '# Changed externally');
 assert.equal(git('log', '-1', '--format=%s'), 'sync');
});

test('a failed prune rolls back changed pages, full-text entries and history together', async () => {
 const keep = kbWrite({scope, title: 'Keep', path: 'keep.md', body: 'indexed journal'});
 const gone = kbWrite({scope, title: 'Gone', path: 'gone.md', body: 'obsolete'});
 writeFileSync(pagePath('keep.md'), '# Replacement');
 rmSync(pagePath('gone.md'));
 db.exec(`CREATE TEMP TRIGGER fail_prune BEFORE DELETE ON documents
  BEGIN SELECT RAISE(ABORT, 'injected prune failure'); END;`);
 try {
  await assert.rejects(kbSyncAsync(), /injected prune failure/);
 } finally {
  db.exec('DROP TRIGGER fail_prune');
 }
 assert.deepEqual(history(keep.id), ['indexed journal']);
 assert.ok(kbSearch(scope, 'journal').some(r => r.id === keep.id));
 assert.equal(kbRead(scope, {id: gone.id}).body, 'obsolete');
 await kbSyncAsync();
 assert.equal(kbRead(scope, {id: keep.id}).body, '# Replacement');
 assert.throws(() => kbRead(scope, {id: gone.id}), {statusCode: 404});
});

test('a completed edit during enumeration wins over the stale scan and keeps its Git revision', async t => {
 const page = kbWrite({scope, title: 'Move', path: 'old.md', body: 'before'});
 const readdir = fs.readdir;
 let created;
 const mock = t.mock.method(fs, 'readdir', async (path, ...args) => {
  const entries = await readdir(path, ...args);
  if (path === join(libRoot, 'shared')) {
   assert.equal(db.isTransaction, false);
   kbWrite({scope, id: page.id, move: 'new.md', body: 'after'}, 'Editor');
   created = kbWrite({scope, path: 'fresh.md', title: 'Fresh', body: 'concurrent needle'}, 'Editor');
  }
  return entries;
 });
 try {
  await kbSyncAsync();
 } finally {
  mock.mock.restore();
 }
 assert.equal(kbRead(scope, {id: page.id}).body, 'after');
 assert.ok(kbSearch(scope, 'needle').some(r => r.id === created.id));
 assert.match(readFileSync(pagePath('INDEX.md'), 'utf8'), /new\.md/);
 assert.match(readFileSync(pagePath('INDEX.md'), 'utf8'), /fresh\.md/);
 assert.deepEqual(history(page.id), ['before', 'after']);
 assert.deepEqual(git('log', '-2', '--format=%s').split('\n'), ['Editor: Fresh', 'Editor: Move']);
 await kbSyncAsync();
 assert.deepEqual(history(page.id), ['before', 'after']);
});

test('a stale file read cannot supersede an edit that completed while it was in flight', async t => {
 const page = kbWrite({scope, title: 'Race', path: 'race.md', body: 'old text'});
 const read = fs.readFile;
 const mock = t.mock.method(fs, 'readFile', async (path, ...args) => {
  const text = await read(path, ...args);
  if (path === pagePath('race.md')) kbWrite({scope, id: page.id, body: 'new text'});
  return text;
 });
 try {
  await kbSyncAsync();
 } finally {
  mock.mock.restore();
 }
 assert.equal(kbRead(scope, {id: page.id}).body, 'new text');
 assert.deepEqual(history(page.id), ['old text', 'new text']);
});

test('restoring an externally removed page with its original id appends to history', async () => {
 const page = kbWrite({scope, title: 'History', path: 'history.md', body: 'first'});
 kbWrite({scope, id: page.id, body: 'second'});
 const file = pagePath('history.md');
 const saved = readFileSync(file, 'utf8');
 rmSync(file);
 await kbSyncAsync();
 assert.throws(() => kbRead(scope, {id: page.id}), {statusCode: 404});
 writeFileSync(file, saved.replace('second', 'third'));
 await kbSyncAsync();
 assert.deepEqual(history(page.id), ['first', 'second', '\nthird\n']);
 assert.equal(kbRead(scope, {id: page.id}).version, 3);
});

test('a backup started mid-scan detects publication, and a clean scan leaves it valid', async t => {
 const file = pagePath('import.md');
 writeFileSync(file, '# Imported');
 let verify;
 const read = fs.readFile;
 const mock = t.mock.method(fs, 'readFile', async (path, ...args) => {
  if (path === file) verify = verifyLibraryBackup();
  return read(path, ...args);
 });
 try {
  await Promise.all([kbSyncAsync(), kbSyncAsync()]);
 } finally {
  mock.mock.restore();
 }
 assert.equal(typeof verify, 'function');
 assert.throws(verify, {statusCode: 409});
 assert.equal(git('show', 'HEAD:private/import.md'), '# Imported');
 const unchanged = verifyLibraryBackup();
 await kbSyncAsync();
 unchanged();
});
