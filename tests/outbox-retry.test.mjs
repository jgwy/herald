import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('a send with no answer is retried on idempotent channels, a refusal fails and tells the owner', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-outbox-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db, saveCredential, setSetting} = await import('../core/store.ts');
 t.after(() => db.close());
 const {addChannel, refused} = await import('../core/channel.ts');
 const {enqueue} = await import('../core/conversation/collab.ts');
 const {deliverOutbox} = await import('../core/conversation/connectors.ts');
 let mode = 'ok';
 const sent = [];
 const deliver = async (_c, _origin, o) => {
  if (mode === 'timeout') throw new Error('socket hang up');
  if (mode === 'refused') throw refused('飞书拒绝（230002）：bot not in chat');
  sent.push(o.id);
  return 'om_' + sent.length;
 };
 const base = {label: 'x', scenes: {}, config: {save: 'bot'}, start() {}, deliver};
 addChannel({...base, id: 'fake', idempotentDelivery: true});
 addChannel({...base, id: 'plain'});
 for (const kind of ['fake', 'plain']) saveCredential('team', kind, {enabled: true, appId: 'bot', ownerId: 'owner', privateChatId: 'pc'});
 setSetting('supervisor', {spaceId: 'team', kind: 'fake', appId: 'bot'});
 const to = platform => ({platform, appId: 'bot', chatId: 'group', configSpace: 'team'});
 const row = id => db.prepare('SELECT * FROM outbox WHERE id=?').get(id);
 const due = id => db.prepare("UPDATE outbox SET retry_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(id);

 // No answer: back to pending with a later retry time, not picked up before it; then sent with the same row id.
 mode = 'timeout';
 const a = enqueue(to('fake'), '回复 A', {kind: 'result'});
 await deliverOutbox();
 assert.equal(row(a).status, 'pending');
 assert.equal(row(a).attempts, 1);
 assert.ok(row(a).retry_at > new Date().toISOString());
 assert.match(row(a).error, /socket hang up/);
 mode = 'ok';
 await deliverOutbox();
 assert.equal(row(a).status, 'pending');
 due(a);
 await deliverOutbox();
 assert.equal(row(a).status, 'sent');
 assert.deepEqual(sent, [a]);

 // Retries run out: unknown, and the owner hears that the asker got nothing.
 mode = 'timeout';
 const b = enqueue(to('fake'), '回复 B', {kind: 'result'});
 for (let i = 0; i < 4; i++) { due(b); await deliverOutbox(); }
 assert.equal(row(b).status, 'unknown');
 assert.equal(row(b).attempts, 4);
 const notices = () => db.prepare("SELECT body FROM outbox WHERE json_extract(origin,'$.privateOnly')=1").all().map(r => r.body);
 assert.ok(notices().some(x => x.includes('没有确认送达') && x.includes('回复 B')));

 // Refused: failed at once, no retry.
 mode = 'refused';
 const c = enqueue(to('fake'), '回复 C', {kind: 'message'});
 await deliverOutbox();
 assert.equal(row(c).status, 'failed');
 assert.match(row(c).error, /bot not in chat/);
 assert.ok(notices().some(x => x.includes('平台拒绝') && x.includes('回复 C')));

 // A channel that might post twice is never retried; neither is a message older than the retry window.
 mode = 'timeout';
 const d = enqueue(to('plain'), '回复 D', {kind: 'result'});
 await deliverOutbox();
 assert.equal(row(d).status, 'unknown');
 const e = enqueue(to('fake'), '回复 E', {kind: 'notice'});
 db.prepare('UPDATE outbox SET created=? WHERE id=?').run(new Date(Date.now() - 2 * 3600e3).toISOString(), e);
 await deliverOutbox();
 assert.equal(row(e).status, 'unknown');
 // A notice that fails does not produce another notice.
 assert.ok(!notices().some(x => x.includes('回复 E')));
});
