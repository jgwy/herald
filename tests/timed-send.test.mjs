import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('timed messages wait for their time and a woken task gets no receipt', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-timed-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db} = await import('../core/store.ts');
 t.after(() => db.close());
 const {enqueue} = await import('../core/conversation/collab.ts');
 const {deliverOutbox} = await import('../core/conversation/connectors.ts');
 const {woke, receiptReminder, placeWoken} = await import('../core/conversation/conversation.ts');
 db.exec('PRAGMA foreign_keys=OFF');
 const origin = {platform: 'chat', appId: 'bot', chatId: 'c1', configSpace: 'team'};
 const task = (id, status = 'running') => db.prepare('INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,?,?,?,?,?,?)')
  .run(id, 'team', 't', 'p', status, 'work', JSON.stringify(origin), new Date(Date.now() - 3600e3).toISOString(), new Date(Date.now() - 3600e3).toISOString());
 task('live'); task('gone', 'cancelled');
 const later = new Date(Date.now() + 3600e3).toISOString(), earlier = new Date(Date.now() - 1000).toISOString();
 const statusOf = id => db.prepare('SELECT status,error FROM outbox WHERE id=?').get(id);
 const wait = enqueue(origin, '周报正文', {taskId: 'live', kind: 'message', notBefore: later});
 const due = enqueue(origin, '到点了', {taskId: 'live', kind: 'message', notBefore: earlier});
 const dropped = enqueue(origin, '取消的', {taskId: 'gone', kind: 'message', notBefore: earlier});
 await deliverOutbox();
 assert.equal(statusOf(wait).status, 'pending');
 // No bot connection in this test: being picked up at all shows up as blocked for that reason.
 assert.equal(statusOf(due).status, 'blocked');
 assert.match(statusOf(dropped).error, /取消/);

 // First round: receipts as usual. After a finished round (a scheduled wake): none.
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES('live','codex','start','',?)").run(new Date(Date.now() - 60e3).toISOString());
 db.prepare("DELETE FROM outbox WHERE task_id='live'").run();
 const row = () => db.prepare("SELECT * FROM tasks WHERE id='live'").get();
 assert.equal(woke(row()), false);
 assert.ok(receiptReminder(row()));
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES('live','codex','result','done',?)").run(new Date().toISOString());
 assert.equal(woke(row()), true);
 assert.equal(receiptReminder(row()), null);

 // A woken task posts a fresh group message, not a reply in the topic it was asked in, unless it asks for the topic.
 const asked = {...origin, messageId: 'om_1', threadId: 'omt_1'};
 const fresh = placeWoken(asked, '【日报】正文');
 assert.equal(fresh.origin.threadId, null);
 assert.equal(fresh.origin.messageId, null);
 assert.equal(placeWoken(asked, '[话题] 补一句').body, '补一句');
});
