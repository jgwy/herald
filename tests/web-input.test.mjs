import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-web-input-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode: 'team', agent: {name: 'Agent'}, owner: {name: 'Owner'}});
process.env.HERALD_WEB_DEBOUNCE_MS = '5000';
writeFileSync(process.env.HERALD_KEY, randomBytes(32));

const {db, now} = await import('../core/store.ts');
const {chatRoutes} = await import('../core/api/chat.ts');
const {setActor} = await import('../core/auth/guard.ts');
const {sessionHome} = await import('../core/container/files.ts');
const {preloadAttachments} = await import('../core/conversation/attachments.ts');
const {buildPrompt, takeNotices, orphanNotices} = await import('../core/conversation/conversation.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const {resetWebDebounceForTests} = await import('../core/api/chat-coalesce.ts');

db.prepare("INSERT INTO spaces(id,name,kind,created,platform,position) VALUES('team','Team','company',?,'',10)").run(now());
for (const id of ['member', 'other']) {
 db.prepare("INSERT INTO space_members(space_id,user_id,role,created) VALUES('team',?, 'member',?)").run(id, now());
}
const app = fastify();
app.addHook('onRequest', async req => {
 const userId = req.headers.user || 'owner';
 const isOwner = userId === 'owner';
 setActor(req, {userId, displayName: userId, isOwner, role: isOwner ? 'owner' : 'member', spaces: ['team']});
});
chatRoutes(app);
after(async () => {
 await app.close();
 resetWebDebounceForTests();
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

async function post(url, payload, user = 'owner', status = 200) {
 const res = await app.inject({method: 'POST', url, payload, headers: {user}});
 assert.equal(res.statusCode, status, res.body);
 return res.json();
}

async function thread(user = 'owner') {
 const {id} = await post('/api/chat/threads', {spaceId: 'team'}, user);
 return (payload, status) => post(`/api/chat/threads/${id}/messages`, payload, user, status);
}

const getTask = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
function start(id, expired = false) {
 const startTime = expired ? '2000-01-01T00:00:00Z' : now();
 db.prepare("UPDATE tasks SET status='running', attempts=1, run_started=? WHERE id=?").run(startTime, id);
}
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const image = name => ({name, mime: 'image/gif', dataUrl: 'data:image/gif;base64,' + gif.toString('base64')});

// The two inputs used by startTask before dispatch to a harness. No workers are launched.
async function workerInput(id) {
 const task = getTask(id);
 const home = sessionHome(task);
 mkdirSync(home, {recursive: true});
 const images = await preloadAttachments(task, JSON.parse(task.origin), home);
 for (const path of images) {
  assert.match(path, /^\/session\/downloads\/[a-f0-9-]+\.gif$/);
  assert.deepEqual(readFileSync(join(home, path.slice('/session/'.length))), gif);
 }
 return {images, prompt: buildPrompt(task)};
}

test('queued replace and safe rerun give the worker just the images still shown in the conversation', () => quiescent(async () => {
 const send = await thread();
 const first = await send({text: '说明图片', images: [image('first.gif')]});
 const second = await send({images: [image('old.gif')]});
 assert.equal(second.taskId, first.taskId);
 const next = await send({text: '第二张', images: [image('new.gif')], replaceLast: true, targetTaskId: first.taskId});
 const kept = await send({text: '改写第二张', replaceLast: true});
 assert.equal(kept.taskId, first.taskId);
 const before = await workerInput(first.taskId);
 assert.match(before.prompt, /改写第二张/);
 assert.deepEqual(before.images.map(p => p.split('/').pop()), [first, next].map(r => r.images[0].url.split('/').pop()));
 assert.equal((await app.inject({url: second.images[0].url})).statusCode, 404);
 start(first.taskId);
 const rerun = await send({text: '最后一张', replaceLast: true, images: [image('latest.gif')]});
 assert.equal(rerun.coalesced, 'superseded');
 assert.equal(getTask(first.taskId).status, 'cancelled');
 const after = await workerInput(rerun.taskId);
 assert.ok(!after.prompt.includes('改写第二张'));
 assert.deepEqual(after.images.map(p => p.split('/').pop()), [first, rerun].map(r => r.images[0].url.split('/').pop()));
 await send({text: '冲突', targetTaskId: first.taskId, replaceLast: true}, 409);
}));

test('short notices are consumed once, long or image follow-ups reach a new worker without truncation', () => quiescent(async () => {
 const send = await thread();
 const {taskId} = await send({text: '请汇总'});
 start(taskId, true);
 const note = await send({text: '增加结论'});
 assert.equal(note.coalesced, 'notice');
 assert.match(takeNotices(taskId), /增加结论$/);
 assert.equal(takeNotices(taskId), null);
 await send({text: '旧任务不能改写', replaceLast: true}, 409);
 const text = '补'.repeat(39995) + '结尾请保留';
 const long = await send({text});
 assert.notEqual(long.taskId, taskId);
 assert.ok((await workerInput(long.taskId)).prompt.endsWith(text));
 assert.equal(takeNotices(taskId), null);
 start(long.taskId, true);
 const photo = await send({images: [image('follow.gif')]});
 assert.notEqual(photo.taskId, long.taskId);
 assert.equal((await workerInput(photo.taskId)).images.length, 1);
 assert.equal(takeNotices(long.taskId), null);
}));

test('member follow-ups cannot mutate a previously approved turn, and images stay scoped to the author', () => quiescent(async () => {
 const send = await thread('member');
 const first = await send({text: '原请求', images: [image('one.gif')]});
 const url = first.images[0].url;
 assert.equal((await app.inject({url, headers: {user: 'other'}})).statusCode, 404);
 assert.deepEqual((await app.inject({url, headers: {user: 'member'}})).rawPayload, gif);
 assert.equal(getTask(first.taskId).status, 'awaiting_approval');
 db.prepare("UPDATE tasks SET status='queued', approved=? WHERE id=?").run(now(), first.taskId);
 const queued = await send({text: '新请求'});
 assert.equal(getTask(queued.taskId).status, 'awaiting_approval');
 assert.equal(getTask(first.taskId).prompt, '原请求');
 assert.equal((await workerInput(first.taskId)).images.length, 1);
 start(first.taskId);
 const follow = await send({text: '运行中补充'});
 assert.equal(getTask(follow.taskId).status, 'awaiting_approval');
 assert.equal(getTask(follow.taskId).approved, null);
 assert.equal(takeNotices(first.taskId), null);
 assert.equal(getTask(first.taskId).status, 'running');
 await send({text: '更换空间', spaceId: 'private'}, 409);
}));

test('mode switches and session changes keep queued requests separate', () => quiescent(async () => {
 const send = await thread();
 const work = await send({text: '执行任务'});
 const qa = await send({text: '只读咨询', mode: 'qa'});
 assert.notEqual(qa.taskId, work.taskId);
 assert.equal(getTask(qa.taskId).mode, 'qa');
 assert.equal(getTask(work.taskId).prompt, '执行任务');
 const fresh = await send({text: '开始新会话', mode: 'qa', newSession: true});
 assert.notEqual(fresh.sessionKey, qa.sessionKey);
 assert.equal(getTask(qa.taskId).prompt, '只读咨询');
}));

test('redelivery preserves approval and displays each pending notice exactly once', () => quiescent(async () => {
 const send = await thread();
 const {taskId} = await send({text: '原话'});
 start(taskId, true);
 await send({text: '待转交'});
 const task = getTask(taskId);
 const payload = JSON.parse(db.prepare('SELECT payload FROM task_notices WHERE task_id=?').get(taskId).payload);
 db.prepare("UPDATE task_notices SET text='旧版本被截断的通知' WHERE task_id=?").run(taskId);
 payload.origin = {...payload.origin, platform: 'web', isOwner: false, userId: 'member',sessionBase:'owner-base',silent:true};
 payload.approved = null;
 payload.prompt = '过去的待审补充';
 db.prepare('INSERT INTO task_notices(task_id,text,created,payload) VALUES(?,?,?,?)')
  .run(taskId, payload.prompt, now(), JSON.stringify(payload));
 payload.approved=now();
 payload.prompt='已获批的成员补充';
 db.prepare('INSERT INTO task_notices(task_id,text,created,payload) VALUES(?,?,?,?)')
  .run(taskId, payload.prompt, now(), JSON.stringify(payload));
 assert.equal(takeNotices(taskId), null);
 orphanNotices(task);
 orphanNotices(task);
 assert.equal(JSON.parse(getTask(taskId).origin).webUserMessages.length, 1);
 const rows = db.prepare("SELECT prompt,status,approved,session_key,origin FROM tasks WHERE prompt IN ('待转交','过去的待审补充','已获批的成员补充') ORDER BY rowid").all();
 assert.equal(rows.length, 3);
 assert.equal(rows[0].prompt, '待转交');
 assert.equal(rows[0].status, 'queued');
 assert.equal(rows[0].session_key,task.session_key);
 assert.equal(rows[1].status, 'awaiting_approval');
 assert.equal(rows[1].approved, null);
 assert.equal(rows[2].status,'queued');
 assert.equal(rows[2].approved,payload.approved);
 assert.equal(new Set(rows.map(row=>row.session_key)).size,3);
 for(const row of rows.slice(1)){
  const o=JSON.parse(row.origin);
  assert.equal(o.userId,'member');
  assert.equal(o.sessionBase,undefined);
  assert.equal(o.ownerDM,undefined);
  assert.equal(o.silent,undefined);
 }
}));


test('owner completion opt-out follows a merged task, safe rerun and undelivered live follow-up',()=>quiescent(async()=>{
 const send=await thread();
 const silent=id=>JSON.parse(getTask(id).origin).silent;
 const first=await send({text:'Prepare a report'});
 assert.equal(silent(first.taskId),undefined);
 const queued=await send({text:'Include totals',silent:true});
 assert.equal(queued.taskId,first.taskId);
 assert.equal(silent(first.taskId),true);
 start(queued.taskId);
 const next=await send({text:'Include headers',amend:true});
 assert.equal(next.coalesced,'superseded');
 assert.equal(silent(next.taskId),true);
 start(next.taskId,true);
 const follow=await send({text:'One more chart'});
 assert.equal(follow.coalesced,'notice');
 orphanNotices(getTask(next.taskId));
 const copy=db.prepare("SELECT id FROM tasks WHERE prompt='One more chart'").get();
 assert.equal(silent(copy.id),true);
 const fresh=await send({text:'Another report',newSession:true});
 assert.equal(silent(fresh.taskId),undefined);
 start(fresh.taskId,true);
 const snapshot=getTask(fresh.taskId);
 assert.equal((await send({text:'First live follow-up'})).coalesced,'notice');
 assert.equal((await send({text:'Mute this turn',silent:true})).coalesced,'notice');
 orphanNotices(snapshot);
 const copies=db.prepare("SELECT id FROM tasks WHERE prompt IN ('First live follow-up','Mute this turn')").all();
 assert.equal(copies.length,2);
 for(const row of copies)assert.equal(silent(row.id),true);
 await new Promise(resolve=>setImmediate(resolve));
}));
