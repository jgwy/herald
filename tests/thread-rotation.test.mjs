// Rotate topic sessions and ignore sticker-only messages during passive listening.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-thread-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db, now, rotateSession} = await import('../core/store.ts');
const {sessionKeyFor, sessionBase, trivialKind} = await import('../core/conversation/collab.ts');

db.exec('PRAGMA foreign_keys=OFF');
const origin = {platform: 'chat', appId: 'app', chatId: 'g1', senderId: 'member', isPrivate: false, threadId: 'th1'};

test('a follow-up in a thread resumes its conversation until a finished task rotates it', () => {
 const task = randomUUID();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key) VALUES(?,'co','t','p','complete','work',?,?,?,'firstkey')")
  .run(task, JSON.stringify(origin), now(), now());
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status,platform_message_id) VALUES(?,?,'{}','answer',?,'result','sent','om1')").run(randomUUID(), task, now());
 db.prepare("INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,text,thread_id,created,source) VALUES(?,'co','app','g1','om1','answer','th1',?,'event')").run(randomUUID(), now());
 assert.equal(sessionKeyFor('co', origin, 'fallback'), 'firstkey');
 const rebound = {...origin, teamAdmission: 'delegated', teamUserId: 'member-two'};
 assert.equal(sessionKeyFor('co', rebound, 'fallback'), sessionBase('co', rebound));
 const other = {...origin, senderId: 'another-member'};
 assert.equal(sessionKeyFor('co', other, 'fallback'), sessionBase('co', other));
 rotateSession(sessionBase('co', origin));
 assert.equal(sessionKeyFor('co', origin, 'fallback'), 'firstkey-r1');
 rotateSession(sessionBase('co', origin));
 assert.equal(sessionKeyFor('co', origin, 'fallback'), 'firstkey-r2');
});

test('stickers and empty messages are trivial, a real question is not', () => {
 assert.ok(trivialKind('<faceType=6,faceId="0",ext="eyJ0ZXh0Ijoi">'));
 assert.ok(trivialKind('[空消息]'));
 assert.equal(trivialKind('<faceType=1,faceId="298",ext="ey"> 这个部署成功了吗'), null);
 // A person's lone @ asks for an answer to what came before; another agent's, and a sticker with an @, stay small talk.
 assert.equal(trivialKind('@Herald'), null);
 assert.ok(trivialKind('@Herald', true));
 assert.ok(trivialKind('@Herald <faceType=1,faceId="10",ext="ey">'));
});

test('scheduled and warm conversations obey the configured context limit', async () => {
 const {freshenColdSession} = await import('../core/tasks/scheduler.ts');
 const old = new Date(Date.now() - 3 * 3600e3).toISOString();
 const big = JSON.stringify({contextTokens: 369000});
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,usage) VALUES(?,'co','日报','p','scheduled','work','{}',?,?,'daily',?)").run('w1', old, old, big);
 const t = db.prepare("SELECT * FROM tasks WHERE id='w1'").get();
 freshenColdSession(t);
 assert.equal(t.session_key, 'daily-r1');
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,usage) VALUES(?,'co','热','p','queued','work','{}',?,?,'warm',?)").run('w2', now(), now(), big);
 const w = db.prepare("SELECT * FROM tasks WHERE id='w2'").get();
 freshenColdSession(w);
 assert.equal(w.session_key, 'warm-r1');
});

test('a chat keeps its conversation below the configured limit, independently of cache age', () => {
 const chat = {platform: 'chat', appId: 'app', chatId: 'g2', isPrivate: false};
 const base = sessionBase('co', chat);
 const at = (mins) => new Date(Date.now() - mins * 60e3).toISOString();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,usage) VALUES('k1','co','t','p','complete','qa','{}',?,?,?,?)")
  .run(at(45), at(45), base, JSON.stringify({contextTokens: 90000}));
 assert.equal(sessionKeyFor('co', chat, 'x'), base, '45 min, warm: same conversation');
 db.prepare("UPDATE tasks SET updated=?, usage=? WHERE id='k1'").run(at(120), JSON.stringify({contextTokens: 90000}));
 assert.equal(sessionKeyFor('co', chat, 'x'), base, 'below the configured limit: same conversation');
 db.prepare("UPDATE tasks SET usage=? WHERE id='k1'").run(JSON.stringify({contextTokens: 200000}));
 assert.equal(sessionKeyFor('co', chat, 'x'), base + '-g1', 'cold and big: next generation');
});
