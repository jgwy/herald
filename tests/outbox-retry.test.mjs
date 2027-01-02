import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('a send with no answer is retried on idempotent channels, a refusal fails and tells the owner', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-outbox-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_PROFILE=JSON.stringify({defaultLocale:'zh-CN'});
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db, saveCredential, setSetting, setUserMeta, now} = await import('../core/store.ts');
 t.after(() => db.close());
 const {addChannel, refused} = await import('../core/channel.ts');
 const {enqueue} = await import('../core/conversation/collab.ts');
 const {deliverOutbox} = await import('../core/conversation/connectors.ts');
 let mode = 'ok';
 const sent = [];
 const {withLocale,getLocale}=await import('../core/i18n/server.ts');
 const locales=new Map();
 const deliver = async (_c, _origin, o) => {
  locales.set(o.id,getLocale());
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
 assert.ok(notices().some(x => x.includes('未确认送达') && x.includes('回复 B')));

 // Refused: failed at once, no retry.
 mode = 'refused';
 const c = enqueue(to('fake'), '回复 C', {kind: 'message'});
 await deliverOutbox();
 assert.equal(row(c).status, 'failed');
 assert.match(row(c).error, /bot not in chat/);
 assert.ok(notices().some(x => x.includes('平台拒绝') && x.includes('回复 C') && x.includes('bot not in chat')));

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

 // A single pass may handle multiple locales. The notification follows the
 // supervisor recipient even when the failing destination uses Chinese.
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('owner','Owner','owner',?,?)").run(now(),now());
 setUserMeta('owner','language',{locale:'en'});
 setSetting('language:team','zh-CN');
 mode='refused';
 const failed=enqueue(to('plain'),'failed delivery');
 await withLocale('en',deliverOutbox);
 assert.equal(locales.get(failed),'zh-CN');
 assert.match(row(failed).error,/平台拒绝/);
 assert.ok(notices().some(n=>n.includes('platform rejected') && n.includes('failed delivery')));
 const blocked=enqueue(to('plain'),'Bearer '+'x'.repeat(32));
 assert.equal(row(blocked).status,'held');
 assert.match(row(blocked).error,/密钥或凭据/);
 assert.ok(notices().some(n=>n.includes('secret or credential')&&!n.includes('密钥或凭据')));
 setSetting('language:team','en');
 setUserMeta('owner','language',{locale:'zh-CN'});
 mode='ok';
 const english=enqueue(to('plain'),'File: /workspace/summary.md');
 await withLocale('zh-CN',deliverOutbox);
 assert.equal(locales.get(english),'en');
 assert.equal(row(english).body,'File: (workspace)');
 const {unbackedClaims}=await import('../core/conversation/sent-checks.ts');
 const claim=unbackedClaims({id:'empty',origin:'{}'},'I sent the update to the group.');
 assert.equal(claim.length,1);
 const held=enqueue(to('plain'),'I sent the update to the group.',{hold:claim});
 assert.match(row(held).error,/no record of posting to the group/);
 assert.ok(notices().some(n=>n.includes('已发到群里')&&n.includes('I sent the update')));

});
