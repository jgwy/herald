// A mutating tool that waits for the owner's approval: the call refused while waiting (409) must not block the retry
// after he approved, and the approved operation runs exactly once (regression test from Herald).
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-approval-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db, now} = await import('../core/store.ts');
const {recorded} = await import('../core/tasks/operations.ts');
const {requireApproval, decideApproval, fingerprint} = await import('../core/access/approvals.ts');
test.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
db.exec('PRAGMA foreign_keys=OFF');

function approvedWork() {
 const id = randomUUID(), t = now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved) VALUES(?,?,?,?,?,?,?,?,?,?)`)
  .run(id, 'private', 'publish', 'publish', 'running', 'work', JSON.stringify({platform: 'dashboard', test: true}), t, t, t);
 return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
}

test('approval wait, approve, retry: runs once and returns the result', async () => {
 const task = approvedWork(), w = {task_id: task.id, space_id: task.space_id, task};
 const body = {tool: 'site_publish', site: 'docs'};
 let runs = 0;
 const run = async () => { await requireApproval(task, 'site_publish', fingerprint({site: 'docs'}), 'publish docs', 10); runs++; return {ok: true, published: 'docs'}; };
 await assert.rejects(recorded(w, body, run), e => e.statusCode === 409);
 assert.equal(runs, 0);
 const pending = db.prepare("SELECT id FROM op_approvals WHERE task_id=? AND status='pending'").get(task.id);
 decideApproval(pending.id, true);
 assert.deepEqual(await recorded(w, body, run), {ok: true, published: 'docs'});
 assert.equal(runs, 1);
 assert.deepEqual(await recorded(w, body, run), {ok: true, published: 'docs'});
 assert.equal(runs, 1);
});

test('refused after the wait: the retry gets 403 and nothing ran', async () => {
 const task = approvedWork(), w = {task_id: task.id, space_id: task.space_id, task};
 const body = {tool: 'site_publish', site: 'blog'};
 let runs = 0;
 const run = async () => { await requireApproval(task, 'site_publish', fingerprint({site: 'blog'}), 'publish blog', 10); runs++; return {ok: true}; };
 await assert.rejects(recorded(w, body, run), e => e.statusCode === 409);
 const pending = db.prepare("SELECT id FROM op_approvals WHERE task_id=? AND status='pending'").get(task.id);
 decideApproval(pending.id, false, 'not now');
 await assert.rejects(recorded(w, body, run), e => e.statusCode === 403 && /not now/.test(e.message));
 assert.equal(runs, 0);
});

test('a write whose outcome is unknown is still not repeated', async () => {
 const task = approvedWork(), w = {task_id: task.id, space_id: task.space_id, task};
 const body = {tool: 'remote_write', n: 1};
 await assert.rejects(recorded(w, body, async () => { throw Object.assign(new Error('upstream timed out'), {statusCode: 504}); }));
 await assert.rejects(recorded(w, body, async () => ({ok: true})), e => e.statusCode === 409);
});

test('the same arguments in another key order are the same write', async () => {
 const task = approvedWork(), w = {task_id: task.id, space_id: task.space_id, task};
 let runs = 0;
 const run = async () => { runs++; return {ok: true}; };
 await recorded(w, {tool: 'remote_write', a: 1, b: {x: 1, y: 2}}, run);
 assert.deepEqual(await recorded(w, {b: {y: 2, x: 1}, a: 1, tool: 'remote_write'}, run), {ok: true});
 assert.equal(runs, 1);
});
