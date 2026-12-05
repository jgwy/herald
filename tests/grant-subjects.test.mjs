import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('standing grants bind named senders to the channel, application and exact ID', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-grants-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {setSetting, db} = await import('../core/store.ts');
 t.after(() => db.close());
 const {grantAction, grantCovers} = await import('../core/access/grants.ts');
 const owner = {id: 'owner-task', mode: 'work', origin: JSON.stringify({isOwner: true})};
 const sender = {platform: 'chat', appId: 'bot', senderId: 'User-1'};
 const whoCanWrite = (overrides = {}, space = 'team') => grantCovers({
  space_id: space, mode: 'work', origin: JSON.stringify({...sender, senderName: 'Sam', ...overrides}),
 }, 'gitlab');
 const args = {op: 'add', name: 'test', where: ['team'], what: ['write:gitlab']};
 assert.throws(() => grantAction(owner, {...args, who: ['Sam']}), /senderId/);
 assert.throws(() => grantAction(owner, {...args, who: [{senderId: 'User-1'}]}), /senderId/);
 assert.throws(() => grantAction(owner, {...args, who: [sender], where: []}), /where/);
 const {grant} = grantAction(owner, {...args, who: [sender]});
 assert.equal(whoCanWrite(), true);
 assert.equal(whoCanWrite({senderName: 'Renamed'}), true);
 for (const change of [{senderId: 'User-2'}, {senderId: 'user-1'}, {appId: 'other'}, {platform: 'other'}]) {
  assert.equal(whoCanWrite(change), false);
 }
 assert.equal(whoCanWrite({}, 'other-team'), false);

 // A name or sender id resolves through the requests that person has sent: one identity per application.
 db.exec("PRAGMA foreign_keys=OFF");
 const ask = (id, origin) => db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,?,?,?,?,?,?)")
  .run(id, 'team', 't', 'p', 'complete', 'qa', JSON.stringify(origin), '2026-01-01', '2026-01-01');
 ask('a1', {...sender, senderName: 'Sam'});
 ask('a2', {platform: 'chat', appId: 'bot2', senderId: 'U-9', senderName: 'Sam'});
 const {grant: byName} = grantAction(owner, {...args, name: 'by-name', who: ['Sam']});
 assert.deepEqual(byName.who, [sender, {platform: 'chat', appId: 'bot2', senderId: 'U-9'}]);
 assert.deepEqual(grantAction(owner, {...args, name: 'by-id', who: ['User-1']}).grant.who, [sender]);
 ask('a3', {platform: 'chat', appId: 'bot', senderId: 'User-7', senderName: 'Sam'});
 assert.throws(() => grantAction(owner, {...args, name: 'two', who: ['Sam']}), /多个人/);

 setSetting('standingGrants', [{...grant, who: ['Sam', 'User-1', 'agents']}]);
 assert.equal(whoCanWrite(), false);
 assert.equal(whoCanWrite({senderType: 'app'}), true);
 const {grants: [legacy]} = grantAction(owner, {op: 'list'});
 assert.deepEqual(legacy.needsRebind, ['Sam', 'User-1']);
});
