// A topic thread's conversation rotates like any chat's (core/conversation/collab.ts sessionKeyFor), and stickers or
// empty messages start no overheard round (trivialKind). 12-14…16: a long Feishu thread re-read 200–360k tokens per
// message on Opus because every follow-up resumed the thread's first session; QQ face tags woke overheard rounds.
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
const origin = {platform: 'chat', appId: 'app', chatId: 'g1', isPrivate: false, threadId: 'th1'};

test('a follow-up in a thread resumes its conversation until a finished task rotates it', () => {
 const task = randomUUID();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key) VALUES(?,'co','t','p','complete','work','{}',?,?,'firstkey')")
  .run(task, now(), now());
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status,platform_message_id) VALUES(?,?,'{}','answer',?,'result','sent','om1')").run(randomUUID(), task, now());
 db.prepare("INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,text,thread_id,created,source) VALUES(?,'co','app','g1','om1','answer','th1',?,'event')").run(randomUUID(), now());
 assert.equal(sessionKeyFor('co', origin, 'fallback'), 'firstkey');
 rotateSession(sessionBase('co', origin));
 assert.equal(sessionKeyFor('co', origin, 'fallback'), 'firstkey-r1');
 rotateSession(sessionBase('co', origin));
 assert.equal(sessionKeyFor('co', origin, 'fallback'), 'firstkey-r2');
});

test('stickers and empty messages are trivial, a real question is not', () => {
 assert.ok(trivialKind('<faceType=6,faceId="0",ext="eyJ0ZXh0Ijoi">'));
 assert.ok(trivialKind('[空消息]'));
 assert.equal(trivialKind('<faceType=1,faceId="298",ext="ey"> 这个部署成功了吗'), null);
});

test('a wake of a big conversation whose cache went cold starts the next generation', async () => {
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
 assert.equal(w.session_key, 'warm');
});

test('a chat keeps its conversation while the cache is warm or the context small', () => {
 const chat = {platform: 'chat', appId: 'app', chatId: 'g2', isPrivate: false};
 const base = sessionBase('co', chat);
 const at = (mins) => new Date(Date.now() - mins * 60e3).toISOString();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,usage) VALUES('k1','co','t','p','complete','qa','{}',?,?,?,?)")
  .run(at(45), at(45), base, JSON.stringify({contextTokens: 200000}));
 assert.equal(sessionKeyFor('co', chat, 'x'), base, '45 min, warm: same conversation');
 db.prepare("UPDATE tasks SET updated=?, usage=? WHERE id='k1'").run(at(120), JSON.stringify({contextTokens: 30000}));
 assert.equal(sessionKeyFor('co', chat, 'x'), base, 'cold but small: same conversation');
 db.prepare("UPDATE tasks SET usage=? WHERE id='k1'").run(JSON.stringify({contextTokens: 200000}));
 assert.equal(sessionKeyFor('co', chat, 'x'), base + '-g1', 'cold and big: next generation');
});

test('memory folders are per audience; tests get none', async () => {
 const {memoryDirFor} = await import('../core/knowledge/memory.ts');
 const task = (o) => ({id: 'm', space_id: 'co', mode: 'qa', origin: JSON.stringify(o)});
 const own = (o) => ({id: 'm', space_id: 'private', mode: 'qa', origin: JSON.stringify(o)});
 assert.match(memoryDirFor(own({isOwner: true, chatId: 'p1', isPrivate: true, platform: 'chat'})), /spaces\/private\/agent-memory\/owner$/);
 // In a company group the owner's turn uses that group's memory: his private memory never reaches a group.
 assert.match(memoryDirFor(task({isOwner: true, chatId: 'g9', platform: 'chat'})), /spaces\/co\/agent-memory\/chat-/);
 const g1 = memoryDirFor(task({chatId: 'g1', platform: 'chat'})), g2 = memoryDirFor(task({chatId: 'g2', platform: 'chat'}));
 assert.notEqual(g1, g2);
 assert.match(g1, /spaces\/co\/agent-memory\/chat-/);
 assert.equal(memoryDirFor(task({isOwner: true, test: true})), null);
});

test('overheard and tainted turns write no memory; a turn that ends tainted is put back', async () => {
 const {memoryDirFor, snapshotMemory, settleMemory} = await import('../core/knowledge/memory.ts');
 const {writeFileSync: write, readFileSync: read, existsSync: exists} = await import('node:fs');
 const task = (o, extra = {}) => ({id: 'm2', space_id: 'co', mode: 'qa', origin: JSON.stringify(o), ...extra});
 assert.equal(memoryDirFor(task({chatId: 'g3', platform: 'chat', implicit: true})), null);
 assert.equal(memoryDirFor(task({chatId: 'g3', platform: 'chat'}, {taint: '["private"]'})), null);
 const dir = memoryDirFor(task({chatId: 'g3', platform: 'chat'}));
 write(dir + '/MEMORY.md', 'before');
 snapshotMemory(dir, 'm2');
 write(dir + '/MEMORY.md', 'secret');
 write(dir + '/leak.md', 'secret');
 settleMemory(dir, 'm2', true);
 assert.equal(read(dir + '/MEMORY.md', 'utf8'), 'before');
 assert.ok(!exists(dir + '/leak.md'));
 snapshotMemory(dir, 'm3');
 write(dir + '/MEMORY.md', 'kept');
 settleMemory(dir, 'm3', false);
 assert.equal(read(dir + '/MEMORY.md', 'utf8'), 'kept');
});
