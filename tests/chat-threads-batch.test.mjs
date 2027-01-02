import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'herald-chat-batch-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, now, actorForUserId} = await import('../core/sdk.ts');
const {createThread, messages} = await import('../core/api/chat/threads.ts');

test.after(() => {
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

test('owner chat batches questions and bounds outbox and progress reads across regular and proactive tasks', () => {
 const owner = actorForUserId('owner');
 assert.ok(owner);
 const ts1 = '2026-12-30T10:00:00.000Z';
 const ts2 = '2026-12-30T10:01:00.000Z';
 const ts3 = '2026-12-30T10:02:00.000Z';

 // Main thread: one completed task with 25 outbox rows + question, one running task with checkpoints, and one proactive DM.
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`)
  .run('t-main-1', 'private', 'T1', 'hello', 'complete', 'qa', JSON.stringify({platform: 'web', userId: 'owner', webThread: 'main', webUserText: 'hello'}), 'world', ts1, ts1);
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`)
  .run('t-main-2', 'private', 'T2', 'work', 'running', 'work', JSON.stringify({platform: 'web', userId: 'owner', webThread: 'main', webUserText: 'work'}), '', ts2, ts2);
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`)
  .run('t-bg-1', 'private', 'BG', 'cron', 'awaiting_approval', 'work', JSON.stringify({platform: 'cron'}), '', ts3, ts3);

 db.prepare(`INSERT INTO questions(id,task_id,body,answer,created) VALUES(?,?,?,?,?)`)
  .run('q-1', 't-main-1', 'Confirm?', 'Yes', ts1);
 db.prepare(`INSERT INTO questions(id,task_id,body,answer,created) VALUES(?,?,?,?,?)`)
  .run('q-bg', 't-bg-1', 'Approve bg?', null, ts3);

 for (let i = 0; i < 25; i++) {
  db.prepare(`INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,?,?,?,?,?,?)`)
   .run(`ob-${i}`, 't-main-1', JSON.stringify({platform: 'web'}), `msg-${i}`, `2026-12-30T10:00:${String(i).padStart(2, '0')}.000Z`, 'message', 'sent');
 }
 db.prepare(`INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,?,?,?,?,?,?)`)
  .run('ob-proactive', 't-bg-1', JSON.stringify({platform: 'feishu', ownerDM: true}), 'Need approval', ts3, 'notice', 'sent');

 db.prepare(`INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,?,?,?,?)`)
  .run('t-main-2', 'claude-code', 'progress', 'step 1', ts2);
 db.prepare(`INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,?,?,?,?)`)
  .run('t-main-2', 'claude-code', 'progress', 'step 2 latest', ts3);

 const mainRes = messages(owner, 'main', 60);
 assert.equal(mainRes.messages.length, 3);
 const m1 = mainRes.messages.find(m => m.id === 't-main-1');
 const m2 = mainRes.messages.find(m => m.id === 't-main-2');
 const mp = mainRes.messages.find(m => m.id === 'outbox:ob-proactive');
 assert.equal(m1.questions.length, 1);
 assert.equal(m1.questions[0].answer, 'Yes');
 assert.deepEqual(m1.outbox.map(o=>o.body), Array.from({length:20}, (_,i)=>'msg-'+i));
 assert.deepEqual(m2.questions, []);
 assert.equal(m2.progress, 'step 2 latest');
 assert.equal(mp.proactive, true);
 assert.equal(mp.status, 'awaiting_approval');
 assert.equal(mp.questions.length, 1);
 assert.equal(mp.questions[0].question, 'Approve bg?');

 // Side thread: verify batch lookups also attach progress & questions cleanly.
 const side = createThread(owner, {spaceId: 'private', title: 'Side'});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`)
  .run('t-side-1', 'private', 'S1', 'side q', 'running', 'qa', JSON.stringify({platform: 'web', userId: 'owner', webThread: side.id, webUserText: 'side q'}), '', now(), now());
 db.prepare(`INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,?,?,?,?)`)
  .run('t-side-1', 'claude-code', 'progress', 'side running', now());
 const sideRes = messages(owner, side.id, 60);
 assert.equal(sideRes.messages.length, 1);
 assert.equal(sideRes.messages[0].progress, 'side running');
});
