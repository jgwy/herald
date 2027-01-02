import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('timed messages wait for their time and a woken task gets no receipt', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-timed-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_PROFILE = JSON.stringify({groupQuietHours:false});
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
 const {defaultLocale}=await import('../core/i18n/context.ts');
 assert.match(statusOf(dropped).error,defaultLocale==='en'?/cancelled/:/取消/);

 // First round and failover retries (attempts=2) remind after 1 min; qa and woken tasks never nag.
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES('live','codex','start','',?)").run(new Date(Date.now() - 4 * 60e3).toISOString());
 db.prepare("DELETE FROM outbox WHERE task_id='live'").run();
 const row = () => db.prepare("SELECT * FROM tasks WHERE id='live'").get();
 assert.equal(woke(row()), false);
 assert.ok(receiptReminder(row()));
 assert.equal(receiptReminder({...row(), mode: 'qa'}), null);
 db.prepare("INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES('live','codex','result','done',?)").run(new Date().toISOString());
 db.prepare("UPDATE tasks SET prompt=prompt||'\n\n【唤醒】到点后：检查' WHERE id='live'").run();
 assert.equal(woke(row()), true);
 assert.equal(receiptReminder(row()), null);

 // alreadySent must catch in-flight ('sending') messages and self-reports without false-positiving on real answers.
 const {alreadySent} = await import('../core/conversation/sent-checks.ts');
 task('selfrep');
 const mid = enqueue(origin, '提醒一下：集合点改到南门了，不是北门。', {taskId: 'selfrep', kind: 'message'});
 db.prepare("UPDATE outbox SET status='sending' WHERE id=?").run(mid);
 assert.ok(alreadySent('selfrep', origin, '已在群里回复大家：今天下午有课。'));
 assert.ok(alreadySent('selfrep', origin, '已在群里回张三：PPT 正在逐页生成，几分钟内发文件。'));
 assert.ok(alreadySent('selfrep', origin, '已提醒群里集合点改为校区南门、非北门。'));
 assert.ok(alreadySent('selfrep', origin, '刚在群里说明了情况：请再等两分钟。'));
 assert.ok(alreadySent('selfrep', origin, '我在群里回复了大家的消息 om_x100b7d9e2a2db0acc21473e331cca0a。'));
 assert.ok(alreadySent('selfrep', origin, '已在问题对应的话题中补上判别要点，并告知对方。'));
 assert.ok(alreadySent('selfrep', origin, '已完成并发送到群里：使用指南.pptx'));
 assert.equal(alreadySent('selfrep', origin, '已回滚到 v2.1：线上恢复正常。'), null);
 assert.equal(alreadySent('selfrep', origin, '已通知产品组：接口 18:00 上线。'), null);

 // A woken task posts a fresh group message, not a reply in the topic it was asked in, unless it asks for the topic.
 const asked = {...origin, messageId: 'om_1', threadId: 'omt_1'};
 const fresh = placeWoken(asked, '【日报】正文');
 assert.equal(fresh.origin.threadId, null);
 assert.equal(fresh.origin.messageId, null);
 assert.equal(placeWoken(asked, '[话题] 补一句').body, '补一句');
});
