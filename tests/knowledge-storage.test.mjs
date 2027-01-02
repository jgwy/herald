import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, rmSync, chmodSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync, execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'herald-knowledge-'));
process.env.HERALD_DATA = root;
process.env.GIT_CONFIG_GLOBAL = join(root, 'test-gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({scenes: [{id: 'company', name: 'Company'}]});
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 1));

const {db} = await import('../core/store.ts');
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('company','Company','company',?)").run(new Date().toISOString());
const {kbRead, kbWrite, kbDelete, kbSync, libRoot} = await import('../core/knowledge/kb.ts');
const location = path => join(root, path);
after(() => {
 db.close();
 rmSync(root, {recursive: true, force: true});
});

test('implicit title collisions preserve both the indexed page and its Markdown', () => {
 const page = kbWrite({scope: 'private', title: 'Weekly report', body: 'original'});
 const before = readFileSync(location(page.path), 'utf8');
 assert.throws(() => kbWrite({scope: 'private', title: 'Weekly report', body: 'other'}), {statusCode: 409});
 assert.equal(readFileSync(location(page.path), 'utf8'), before);
 assert.equal(kbRead('private', {id: page.id}).body, 'original');
 const revised = kbWrite({scope: 'private', path: page.path, append: 'revision'});
 assert.equal(revised.id, page.id);
 assert.equal(revised.version, 2);
});

test('validation and indexing failures preserve files, assets, versions and old paths', () => {
 const attachment = {name: 'sample.txt', path: '', data: Buffer.from('original sample')};
 const page = kbWrite({scope: 'private', title: 'Movement', body: 'original', files: [attachment]});
 const original = readFileSync(location(page.path));
 const before = kbRead('private', {id: page.id});
 const newPath = join(libRoot, 'private', 'moved.md');
 assert.throws(() => kbWrite({scope: 'private', id: page.id, move: 'moved.md', body: 'x'.repeat(400001)}), {statusCode: 400});
 assert.deepEqual(readFileSync(location(page.path)), original);
 assert.equal(existsSync(newPath), false);

 // Abort just before the transaction commits, after the index and files have changed.
 db.exec("CREATE TEMP TRIGGER fail_knowledge BEFORE INSERT ON events WHEN NEW.kind='knowledge' BEGIN SELECT RAISE(ABORT,'injected write failure'); END;");
 try {
  assert.throws(() => kbWrite({scope: 'private', id: page.id, body: 'changed', files: [{...attachment, data: Buffer.from('changed sample')}]}), /injected write failure/);
  assert.throws(() => kbWrite({scope: 'private', id: page.id, move: 'moved.md', body: 'changed'}), /injected write failure/);
 } finally {
  db.exec('DROP TRIGGER fail_knowledge');
 }
 assert.deepEqual(readFileSync(location(page.path)), original);
 assert.equal(readFileSync(location(page.assets[0]), 'utf8'), 'original sample');
 assert.equal(existsSync(newPath), false);
 assert.deepEqual(kbRead('private', {id: page.id}), before);
 const moved = kbWrite({scope: 'private', id: page.id, move: 'moved.md', body: 'changed'});
 assert.equal(existsSync(location(page.path)), false);
 assert.equal(existsSync(location(moved.path)), true);
 assert.equal(kbRead('private', {id: page.id}).body, 'changed');
});

test('deletion follows the stored scope and rolls back on index failure', () => {
 const page = kbWrite({scope: 'private', title: 'Deletable'});
 assert.throws(() => kbDelete(page.id, ['company', 'shared']), {statusCode: 403});
 db.exec("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT,'injected delete failure'); END;");
 try {
  assert.throws(() => kbDelete(page.id, ['private']), /injected delete failure/);
 } finally {
  db.exec('DROP TRIGGER fail_delete');
 }
 assert.equal(existsSync(location(page.path)), true);
 assert.equal(kbRead('private', {id: page.id}).title, 'Deletable');
 kbDelete(page.id, ['private']);
 assert.equal(existsSync(location(page.path)), false);
 assert.throws(() => kbRead('private', {id: page.id}), {statusCode: 404});
});

test('sync preserves a restored database until its missing library is available', () => {
 const page = kbWrite({scope: 'private', title: 'Restored', body: 'from the backup'});
 const saved = join(root, 'saved-library');
 renameSync(libRoot, saved);
 try {
  assert.throws(kbSync, /library/);
  assert.equal(kbRead('private', {id: page.id}).body, 'from the backup');
  assert.equal(existsSync(libRoot), false);
  mkdirSync(libRoot);
  assert.throws(kbSync, /library/);
  assert.equal(kbRead('private', {id: page.id}).body, 'from the backup');
 } finally {
  rmSync(libRoot, {recursive: true, force: true});
  renameSync(saved, libRoot);
 }
 kbSync();
 assert.equal(kbRead('private', {id: page.id}).body, 'from the backup');
});

test('an interrupted move recovers before re-indexing; temporary files stay out of git', () => {
 const page = kbWrite({scope: 'private', title: 'Crash recovery', body: 'original data'});
 const original = readFileSync(location(page.path));
 // Kill the writer after the old path was removed but before its SQLite transaction commits.
 const program = `
  const {db} = await import(process.env.KB_TEST_STORE);
  const {kbWrite} = await import(process.env.KB_TEST_LIBRARY);
  db.function('stop_writer', () => process.kill(process.pid, 'SIGKILL'));
  db.exec("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON events WHEN NEW.kind='knowledge' BEGIN SELECT stop_writer(); END;");
  kbWrite({scope:'private',id:process.env.KB_TEST_PAGE,move:'interrupted.md',body:'partial'});
 `;
 const run = spawnSync(process.execPath, ['--input-type=module', '-e', program], {env: {...process.env,
  KB_TEST_STORE: new URL('../core/store.ts', import.meta.url).href,
  KB_TEST_LIBRARY: new URL('../core/knowledge/kb.ts', import.meta.url).href,
  KB_TEST_PAGE: page.id,
 }, encoding: 'utf8'});
 assert.equal(run.signal, 'SIGKILL', run.stderr);
 assert.equal(existsSync(location(page.path)), false);
 const scratch = join(libRoot, 'private', '.kb-test.tmp');
 writeFileSync(scratch, 'temporary');
 kbSync();
 assert.deepEqual(readFileSync(location(page.path)), original);
 assert.equal(existsSync(join(libRoot, 'private', 'interrupted.md')), false);
 assert.equal(kbRead('private', {id: page.id}).body, 'original data');
 assert.equal(execFileSync('git', ['-C', libRoot, 'ls-files', '*kb-*.tmp'], {encoding:'utf8'}), '');
});

test('a legacy database restored onto a new initialized scope keeps all its indexed pages', () => {
 const page = kbWrite({scope:'private', title:'Older export'});
 const scope = join(libRoot, 'private');
 const saved = join(root, 'original-scope');
 renameSync(scope, saved);
 try {
  mkdirSync(scope);
  writeFileSync(join(scope, 'INDEX.md'), 'Empty index from a fresh startup');
  writeFileSync(join(scope, '.kb-library-id'), 'different-fresh-install');
  assert.throws(kbSync, /library\/private/);
  assert.equal(kbRead('private', {id:page.id}).title, 'Older export');
 } finally {
  rmSync(scope, {recursive:true, force:true});
  renameSync(saved, scope);
 }
 kbSync();
});

test('writes repair and stage their own paths; sync repairs out-of-band permissions and edits', () => {
 const sibling = kbWrite({scope:'shared', title:'Unrelated permissions', body:'before'});
 const target = location(sibling.path);
 writeFileSync(target, '# External change');
 chmodSync(target, 0o600);
 const page = kbWrite({scope:'private', title:'Permissions', path:'folders/nested/permissions.md', body:'local'});
 assert.equal(statSync(target).mode & 0o777, 0o600);
 assert.equal(statSync(location(page.path)).mode & 0o777, 0o640);
 assert.equal(statSync(join(libRoot,'private','folders','nested')).mode & 0o777, 0o750);
 const changed = execFileSync('git', ['-C',libRoot,'diff','--name-only','HEAD'], {encoding:'utf8'});
 assert.match(changed,/Unrelated-permissions/);
 kbSync();
 assert.equal(statSync(target).mode & 0o777, 0o640);
 assert.equal(execFileSync('git', ['-C',libRoot,'diff','--name-only','HEAD'], {encoding:'utf8'}), '');
});

test('bundle counts include nested and root README descendants while listings stay folded', () => {
 for(const path of ['README.md', 'area/README.md','area/sub/README.md','area/sub/data.md','area/extra.md','other.md']){
  kbWrite({scope:'company', path, title:path, body:'sample'});
 }
 const toc=readFileSync(join(libRoot,'company','INDEX.md'),'utf8');
 assert.match(toc,/\[README\.md\]\(README\.md\).*另含 5 项/);
 assert.match(toc,/\[area\/README\.md\].*另含 3 项/);
 assert.doesNotMatch(toc,/area\/sub|extra.md/);
});

test('a committed edit resumes its revision and git hooks can write to the control DB', () => {
 const page=kbWrite({scope:'private', title:'Committed recovery', body:'old'});
 const program = `
  const {db}=await import(process.env.KB_TEST_STORE);
  const {kbWrite}=await import(process.env.KB_TEST_LIBRARY);
  const exec=db.exec.bind(db);
  db.exec=(sql)=>{const result=exec(sql);if(sql==='COMMIT')process.kill(process.pid,'SIGKILL');return result;};
  kbWrite({scope:'private',id:process.env.KB_TEST_PAGE,title:'Recovered revision',body:'committed'},'Synthetic');
 `;
 const run=spawnSync(process.execPath,['--input-type=module','-e',program],{env:{...process.env,
  KB_TEST_STORE:new URL('../core/store.ts',import.meta.url).href,
  KB_TEST_LIBRARY:new URL('../core/knowledge/kb.ts',import.meta.url).href,KB_TEST_PAGE:page.id,
 },encoding:'utf8'});
 assert.equal(run.signal,'SIGKILL',run.stderr);
 const marker=join(root,'git-hook-ran');
 const hook=join(libRoot,'.git','hooks','pre-commit');
 writeFileSync(hook, `#!${process.execPath}
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(${JSON.stringify(join(root,'control','herald.sqlite'))});
 db.exec('PRAGMA busy_timeout=100; BEGIN IMMEDIATE; ROLLBACK;');
 require('node:fs').writeFileSync(${JSON.stringify(marker)},'ok');
 `, {mode:0o750});
 try {
  kbSync();
 } finally {rmSync(hook,{force:true});}
 assert.equal(readFileSync(marker,'utf8'),'ok');
 assert.equal(kbRead('private',{id:page.id}).body,'committed');
 const subjects=execFileSync('git',['-C',libRoot,'log','-4','--format=%s'],{encoding:'utf8'});
 assert.equal(subjects.split('\n').filter(s=>s==='Synthetic: Recovered revision').length,1);
});

test('a failed git revision keeps its original edit available and retries once the hook recovers', () => {
 const hook=join(libRoot,'.git','hooks','pre-commit');
 writeFileSync(hook,'#!/bin/sh\nexit 1\n',{mode:0o750});
 let page;
 try {
  page=kbWrite({scope:'private',title:'Pending revision',body:'persisted'},'Synthetic');
  assert.equal(kbRead('private',{id:page.id}).body,'persisted');
  assert.throws(()=>kbWrite({scope:'private',id:page.id,body:'later'}),{statusCode:503});
  kbSync();
  assert.equal(kbRead('private',{id:page.id}).body,'persisted');
 } finally {rmSync(hook,{force:true});}
 kbWrite({scope:'private',id:page.id,title:'Next revision',body:'later'},'Synthetic');
 assert.deepEqual(execFileSync('git',['-C',libRoot,'log','-2','--format=%s'],{encoding:'utf8'}).trim().split('\n'),
  ['Synthetic: Next revision','Synthetic: Pending revision']);
});
