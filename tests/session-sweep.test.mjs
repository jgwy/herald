// Scratch of sessions idle for 14 days is deleted, their memory kept (core/tasks/maintenance.ts sweepSessionScratch).
// Owner 12-10: sessions' scratch filled the disk.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, mkdirSync, existsSync, utimesSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-sweep-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');
const {sweepSessionScratch} = await import('../core/tasks/maintenance.ts');

for (const id of ['co-a', 'co-b']) db.prepare('INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,?,?)').run(id, id, 'company', new Date().toISOString());
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();
function session(space, key, {status, updated} = {}) {
 const s = join(dir, 'spaces', space, 'sessions', key);
 for (const d of ['home/.cache', 'work/repo', 'gopath', 'trace', 'harness']) mkdirSync(join(s, d), {recursive: true});
 for (const f of ['notes.md', 'context.json', 'trace/1.jsonl', 'home/.cache/x', 'work/repo/a.bin', 'gopath/p']) writeFileSync(join(s, f), 'x');
 if (status) {
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key) VALUES(?,?,?,?,?,'work','{}',?,?,?)")
   .run(randomUUID(), space, 't', 'p', status, updated, updated, key);
 } else {
  const old = (Date.now() - 30 * 864e5) / 1000;
  for (const f of ['', 'notes.md', 'context.json', 'trace', 'harness', 'home', 'work', 'gopath']) utimesSync(join(s, f), old, old);
 }
 return s;
}

test('idle sessions lose their scratch and keep their memory; active ones are untouched', async () => {
 const idle = session('co-a', 'idle1', {status: 'complete', updated: daysAgo(20)});
 const recent = session('co-a', 'recent1', {status: 'complete', updated: daysAgo(3)});
 const asleep = session('co-a', 'asleep1', {status: 'scheduled', updated: daysAgo(30)});
 const orphan = session('co-b', 'orphan1');
 const n = await sweepSessionScratch();
 assert.equal(n, 2);
 for (const s of [idle, orphan]) {
  for (const kept of ['notes.md', 'context.json', 'trace/1.jsonl', 'harness']) assert.ok(existsSync(join(s, kept)), kept);
  for (const gone of ['home', 'work', 'gopath']) assert.ok(!existsSync(join(s, gone)), gone);
 }
 for (const s of [recent, asleep]) assert.ok(existsSync(join(s, 'work/repo/a.bin')));
});
