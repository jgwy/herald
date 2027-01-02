import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-web-worker-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Agent'}, owner: {name: 'Owner'}, mode: 'team'});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, hash, now} = await import('../core/store.ts');
const {actorForUserId} = await import('../core/auth/actor.ts');
const {chatRoutes} = await import('../core/api/chat.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
const {knowledgeRoutes} = await import('../core/broker/routes/knowledge.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const {startTaskInner} = await import('../core/tasks/start.ts');
const {interactive} = await import('../core/tasks/dispatch.ts');
const {recordEpisode, memoryFor} = await import('../core/knowledge/memory.ts');
const {readSpace, writableScopes} = await import('../core/access/disclosure.ts');
const {kbMounts, kbOverview} = await import('../core/knowledge/kb.ts');

const app = fastify();
app.addHook('onRequest', async req => {
 if (req.url.startsWith('/api/')) req.actor = actorForUserId(req.headers['x-test-user']);
});
chatRoutes(app);
tasksRoutes(app);
knowledgeRoutes(app);
lifecycleRoutes(app);

test.after(async () => {
 await app.close();
 await new Promise(resolve => setImmediate(resolve));
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

const post = (user, url, payload) => app.inject({method: 'POST', url, headers: {'x-test-user': user}, payload});
const row = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);

test('Web membership survives approval and worker handoff without granting a global context', async () => {
 const ts = now();
 db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES('reader','Reader','member',?,?)").run(ts, ts);
 db.prepare("INSERT INTO space_members VALUES('private','reader','member',?)").run(ts);
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('other','Other','company',?)").run(ts);
 kbMounts('private', true);
 for (const [id, space] of [['local', 'private'], ['foreign', 'other']]) {
  db.prepare("INSERT INTO documents(id,space_id,title,body,source,version,updated,path) VALUES(?,?,?,?,'fixture',1,?,?)")
   .run(id, space, id, id, ts, space + '/' + id + '.md');
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,result,status,mode,origin,created,updated) VALUES(?,?,?,?,'hidden','complete','work',?,?,?)")
   .run('prior-' + id, space, 'Needle', 'Needle', JSON.stringify({platform: 'dashboard', isOwner: true}), ts, ts);
  recordEpisode('prior-' + id);
 }

 const thread = await post('reader', '/api/chat/threads', {spaceId: 'private'});
 assert.equal(thread.statusCode, 200);
 const url = '/api/chat/threads/' + thread.json().id + '/messages';
 const sent = await post('reader', url, {text: 'Needle'});
 assert.equal(sent.statusCode, 200);
 const {taskId} = sent.json();
 assert.equal(row(taskId).status, 'awaiting_approval');

 // Stand in only for the external runner. Keep the real HTTP handlers, DB and broker.
 await quiescent(async () => {
  const approval = await post('owner', '/api/tasks/' + taskId + '/approve', {});
  assert.equal(approval.statusCode, 200);
  assert.equal(interactive(row(taskId)), true);
  db.prepare("UPDATE tasks SET status='running' WHERE id=? AND status='queued'").run(taskId);
 });
 const task = row(taskId);
 assert.equal(task.status, 'running');
 assert.deepEqual(writableScopes(task), ['private']);
 assert.deepEqual(kbOverview(readSpace(task)).map(p => p.title), ['local']);
 const mounts = kbMounts(readSpace(task), true);
 assert.equal(mounts.length, 2);
 assert.ok(mounts[1].endsWith(':/library/private:ro'));
 assert.doesNotMatch(memoryFor(task, true), /hidden/);

 const token = randomBytes(32).toString('hex');
 db.prepare("INSERT INTO worker_tokens VALUES(?,?,'private',?)").run(hash(token), taskId, Date.now() + 60000);
 const call = (url, payload = {}) => app.inject({method: 'POST', url, headers: {authorization: 'Bearer ' + token}, payload});
 assert.equal((await call('/checkpoint', {kind: 'progress', text: 'working'})).statusCode, 200);
 assert.equal((await call('/knowledge/read', {id: 'local'})).json().body, 'local');
 assert.equal((await call('/knowledge/read', {id: 'foreign'})).statusCode, 404);
 assert.equal((await call('/knowledge', {scope: 'other', title: 'unrelated'})).statusCode, 403);
 assert.deepEqual((await call('/company-context', {section: 'spaces'})).json().map(s => s.id), ['private']);
 assert.deepEqual((await call('/company-context', {section: 'tasks'})).json().map(t => t.id), [taskId]);
 assert.equal((await call('/task-history', {taskId: 'prior-local'})).statusCode, 403);
 assert.equal((await call('/recall', {id: 'prior-local'})).statusCode, 404);
 assert.equal((await call('/recall', {scope: 'other'})).statusCode, 403);
 assert.equal((await call('/recall', {query: 'Needle'})).json().count, 0);
 db.exec("UPDATE space_members SET role='viewer' WHERE user_id='reader'");
 assert.equal((await call('/result', {text: 'discard'})).statusCode, 403);
 assert.equal(row(taskId).status, 'running');
 db.exec("UPDATE space_members SET role='member' WHERE user_id='reader'");
 assert.equal((await call('/result', {text: 'answer'})).statusCode, 200);
 assert.equal(row(taskId).status, 'complete');
 assert.equal(db.prepare('SELECT count(*) n FROM outbox WHERE task_id=?').get(taskId).n, 0);
 const history = await app.inject({url, headers: {'x-test-user': 'reader'}});
 assert.equal(history.json().messages[0].assistantText, 'answer');
 assert.equal((await call('/result', {text: 'duplicate'})).statusCode, 403);
 assert.equal(row(taskId).result, 'answer');

 db.exec("UPDATE users SET status='disabled' WHERE id='reader'");
 db.prepare("UPDATE tasks SET status='scheduled',next_wake=? WHERE id=?").run(ts, taskId);
 assert.equal(await startTaskInner('private', row(taskId)), false);
 assert.equal(row(taskId).status, 'cancelled');
});

test('shared IM history excludes Web conversations while preserving other IM activity', async () => {
 const ts = now();
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('team','Team','company',?)").run(ts);
 const examples = [
  ['team-web', {platform: 'web', userId: 'team-user', webThread: 'side-a'}],
  ['team-private', {platform: 'dashboard', userId: 'owner', isOwner: true, webThread: 'side-b'}],
  ['team-direct', {platform: 'web', userId: 'team-user'}],
  ['team-group', {platform: 'feishu', chatId: 'group', isPrivate: false}],
 ];
 const create = db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,result,status,mode,origin,created,updated,session_key,usage)
  VALUES(?,'team','IntegrationNote','IntegrationNote',?,'complete','work',?,?,?,?,'{"total":{"output_tokens":3200}}')`);
 for (const [id, origin] of examples) {
  create.run(id, id + ' '.repeat(42) + 'result', JSON.stringify(origin), ts, ts, id);
  recordEpisode(id);
 }
 const token = randomBytes(32).toString('hex');
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('team-im','team','IntegrationNote','IntegrationNote','running','qa',?,?,?)")
  .run(JSON.stringify({platform: 'feishu', chatId: 'group'}), ts, ts);
 db.prepare("INSERT INTO worker_tokens VALUES(?,'team-im','team',?)").run(hash(token), Date.now() + 60000);
 const call = (url, payload = {}) => app.inject({method: 'POST', url, headers: {authorization: 'Bearer ' + token}, payload});
 const context = await call('/company-context', {section: 'tasks'});
 assert.deepEqual(context.json().map(t => t.id).sort(), ['team-group', 'team-im']);
 const memories = await call('/recall', {query: 'IntegrationNote'});
 assert.equal(memories.json().count, 1);
 assert.match(memories.json().items[0].outcome, /team-group/);
 const attached = memoryFor(row('team-im'), true);
 assert.match(attached, /team-group/);
 assert.doesNotMatch(attached, /team-web|team-private|team-direct/);
 for (const [taskId] of examples.slice(0, 3)) {
  assert.equal((await call('/recall', {id: taskId})).statusCode, 404);
  assert.equal((await call('/task-history', {taskId})).statusCode, 403);
 }
 assert.equal((await call('/task-history', {taskId: 'team-group'})).statusCode, 200);
});
