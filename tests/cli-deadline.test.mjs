import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after} from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'herald-cli-deadline-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = '{}';
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 1));
const {db} = await import('../core/store.ts');
const {adopt, running} = await import('../core/tasks/scheduler.ts');
after(() => {
 db.close();
 rmSync(root, {recursive: true, force: true});
});

const start = Date.parse('2026-01-01T00:00:00Z');
const hour = 3_600_000;
const task = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
function createRun(id, deadline) {
 const stamp = new Date(start).toISOString();
 db.prepare(`INSERT INTO tasks (id,space_id,title,prompt,status,mode,origin,created,updated,attempts,cli_deadline)
 VALUES (?, 'private', '', '', 'running','qa','{"cli":true}',?,?,1,?)`).run(id, stamp, stamp, deadline);
}

test('restart preserves a CLI deadline and an older timer cannot stop the next attempt', t => {
 t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: start});
 const id = 'two-attempts';
 createRun(id, start + 40);
 adopt(task(id));
 db.prepare('UPDATE tasks SET attempts=2,cli_deadline=? WHERE id=?').run(start + 80, id);
 adopt(task(id));
 t.mock.timers.tick(41);
 assert.equal(task(id).status, 'running');
 t.mock.timers.tick(40);
 assert.equal(task(id).status, 'blocked');
 assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE task_id=? AND kind='blocked'").get(id).n, 1);
 running.delete(id);
});

test('an adopted legacy CLI run keeps its original start time and a scheduled result is left alone', t => {
 t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: start});
 const id = 'legacy-run';
 createRun(id, null);
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,'test','start','prompt',?)")
  .run(id, new Date(start - hour + 25).toISOString());
 adopt(task(id));
 assert.equal(task(id).cli_deadline, start + 25);
 db.prepare("UPDATE tasks SET status='scheduled' WHERE id=?").run(id);
 t.mock.timers.tick(26);
 assert.equal(task(id).status, 'scheduled');
 running.delete(id);
});
