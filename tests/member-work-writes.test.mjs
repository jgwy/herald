import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test("members' work writes like approved work; the owner's yes clears the delegation mark", async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-member-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db} = await import('../core/store.ts');
 t.after(() => db.close());
 const {can} = await import('../core/access/policy.ts');
 const {decide} = await import('../core/conversation/collab.ts');
 db.exec('PRAGMA foreign_keys=OFF');
 const origin = {platform: 'chat', appId: 'bot', chatId: 'g', configSpace: 'team', senderId: 'm1', delegated: true};
 const at = new Date().toISOString();
 const add = (id, mode, approved, o, status = 'running') => db.prepare('INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run(id, 'team', 't', 'p', status, mode, JSON.stringify(o), at, at, approved);
 const row = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 add('member', 'work', at, origin);
 assert.equal(can(row('member'), 'tool.write', {tool: 'git'}), null);
 assert.equal(can(row('member'), 'tool.write', {tool: 'host'}), null);
 add('qa', 'qa', at, {...origin, delegated: false});
 assert.match(can(row('qa'), 'tool.write', {tool: 'git'}), /request_work/);
 // A request escalated from members' work and approved by the owner carries his approval, not the delegation.
 add('asked', 'work', null, origin, 'awaiting_approval');
 decide(row('asked'), true);
 const o = JSON.parse(row('asked').origin);
 assert.equal(o.ownerApproved, true);
 assert.equal(o.delegated, false);
 assert.equal(can(row('asked'), 'tool.write', {tool: 'git'}), null);
});
