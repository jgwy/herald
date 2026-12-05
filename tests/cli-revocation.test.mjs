import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('disabling a CLI account retires its outstanding work and keeps other accounts intact', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-cli-account-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 await import('../channels/cli/guest.ts');
 const {db, now} = await import('../core/store.ts');
 t.after(() => db.close());
 const {setCliAccountStatus, retireInactiveCliWork} = await import('../core/tasks/cli-account.ts');
 const {taskCreate} = await import('../core/tasks/scheduler.ts');
 const {guestBlock} = await import('../core/access/guest.ts');
 const origin = cliUser => ({cli: true, cliUser});
 for (const user of ['one', 'two']) {
  db.prepare("INSERT INTO cli_users(id,name,status,created) VALUES(?,?,'active',?)").run(user,user,now());
  db.prepare("INSERT INTO cli_keys VALUES(?,?,'key','prefix',?,NULL)").run(user,user,now());
 }
 const task = (id, user, status) => db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,next_wake)
  VALUES(?,'private','Task','Test',?,'work',?,?,?,?)`).run(id,status,JSON.stringify(origin(user)),now(),now(),now());
 for (const status of ['queued','running','scheduled','awaiting_approval','paused','blocked','complete']) task(status,'one',status);
 task('other','two','queued');
 const token = db.prepare("INSERT INTO worker_tokens VALUES(?,?,'private',?)");
 for (const id of ['running','complete','other']) token.run(id,id,Date.now()+10000);
 const approval = db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES(?,?,'tool','fp','summary',?,?)");
 approval.run('past','complete','approved',now());
 approval.run('unrelated','other','pending',now());

 await assert.rejects(setCliAccountStatus('one','revoked',() => { throw new Error('invalid update'); }));
 assert.equal(db.prepare("SELECT status FROM cli_users WHERE id='one'").get().status, 'active');
 await setCliAccountStatus('one','revoked');
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE status='cancelled' AND next_wake IS NULL").get().n, 6);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='complete'").get().status, 'complete');
 assert.equal(db.prepare("SELECT status FROM op_approvals WHERE id='past'").get().status, 'closed');
 assert.equal(db.prepare("SELECT status FROM op_approvals WHERE id='unrelated'").get().status, 'pending');
 assert.deepEqual(db.prepare('SELECT task_id FROM worker_tokens').all().map(r=>r.task_id), ['other']);
 assert.deepEqual(db.prepare('SELECT user_id FROM cli_keys').all().map(r=>r.user_id), ['two']);
 assert.ok(guestBlock({space_id:'guest', origin:JSON.stringify(origin('one'))}, '/progress', {}));
 await assert.rejects(taskCreate('private','later','later','work',origin('one'),false), {statusCode:403});

 task('old-wake','one','scheduled');
 await retireInactiveCliWork();
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='old-wake'").get().status, 'cancelled');
 await setCliAccountStatus('one','active');
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE status='cancelled'").get().n, 7);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='other'").get().status, 'queued');
 const {findCliAccount} = await import('../core/access/who.ts');
 db.prepare("UPDATE cli_users SET name='colleague'").run();
 assert.equal(findCliAccount('one').id, 'one');
 assert.throws(() => findCliAccount('colleague'), {statusCode:409});
 db.prepare("UPDATE cli_users SET name='one' WHERE id='two'").run();
 assert.equal(findCliAccount('one').id, 'one');
 assert.equal(findCliAccount('colleague').id, 'one');
});
