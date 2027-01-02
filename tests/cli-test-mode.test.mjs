import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-cli-test-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'master.key');
process.env.HERALD_PROFILE = '{}';
writeFileSync(process.env.HERALD_KEY, randomBytes(32));

const {db, now, hash, setSetting, saveCredential} = await import('../core/store.ts');
await import('../channels/cli/guest.ts');
const {deliverOutbox} = await import('../core/conversation/connectors.ts');
const {cliRoutes, issueKey} = await import('../channels/cli/server.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {handoff} = await import('../core/conversation/conversation.ts');
const {continuity} = await import('../core/tasks/continuity.ts');
const {can} = await import('../core/access/policy.ts');
const {checkTestDelivery, larkTool} = await import('../channels/feishu/tool.ts');
const app = fastify();
let askHandler;
app.addHook('onRoute', route => {
 if (route.url === '/api/cli/ask') askHandler = route.handler;
});
cliRoutes(app);
lifecycleRoutes(app);
after(async () => {
 await app.close();
 db.close();
 rmSync(root, {recursive: true, force: true});
});

function seed(id, sessionKey, testing) {
 const origin = JSON.stringify({platform: 'dashboard', cli: true, cliUser: 'owner', ...(testing ? {test: true} : {})});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,session_key,result,created,updated)
  VALUES(?,'private',?,?,'complete','work',?,?,?,?,?)`).run(id, id, id, origin, sessionKey, id, now(), now());
 return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
}

test('blocking questions reach CLI status with and without a connected supervisor', async () => {
 const userKey = issueKey('owner', 'test');
 for (const connected of [false, true]) {
  const id = 'question-' + connected;
  const target = {platform: 'fake', configSpace: 'private', appId: 'app', chatId: 'owner'};
  if (connected) {
   saveCredential('private', 'fake', {enabled: true, appId: 'app', ownerId: 'owner', privateChatId: 'owner'});
   setSetting('supervisor', {spaceId: 'private', kind: 'fake', appId: 'app'});
  }
  seed(id, id, true);
  db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(id);
  db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(id), id, 'private', Date.now() + 60000);
  const question = await app.inject({method: 'POST', url: '/question', headers: {authorization: 'Bearer ' + id}, payload: {question: id}});
  assert.equal(question.statusCode, 200, question.body);
  const request = await app.inject({method: 'POST', url: '/request', headers: {authorization: 'Bearer ' + id}, payload: {title: 'child', prompt: 'test request'}});
  assert.equal(request.statusCode, 200, request.body);
  const status = await app.inject({url: '/api/cli/tasks/' + id, headers: {authorization: 'Bearer ' + userKey}});
  assert.equal(status.statusCode, 200, status.body);
  assert(status.json().messages.some(m => m.text.includes(id) && m.text.includes(question.json().id)));
  assert(status.json().messages.some(m => m.text.includes(request.json().id)));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 0);
  if (connected) {
   // Before task IDs were recorded for operation notifications only their approval reference survived.
   db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES('old',?,'demo','fp','example','pending',?)").run(id, now());
   db.prepare("INSERT INTO outbox(id,origin,body,created,kind,ref) VALUES('old-notice',?,'old approval',?,'opapproval','old')").run(JSON.stringify(target), now());
   await deliverOutbox();
   assert.equal(db.prepare("SELECT status FROM outbox WHERE id='old-notice'").get().status, 'blocked');
   assert(db.prepare("SELECT 1 FROM events WHERE task_id=? AND kind='cli_message' AND message='old approval'").get(id));
  }
 }
});

test('real handoffs and knowledge passes exclude test turns', () => {
 const real = seed('real-result', 'session', false);
 seed('test-only-result', 'session~test123', true);
 const next = seed('real-next', 'session', false);
 assert(handoff(next).includes(real.result));
 assert(!handoff(next).includes('test-only-result'));
 assert.deepEqual(continuity(next, 'session').conversation.map(p => p.title), [real.title]);
 const distiller = {...next, mode: 'distill'};
 assert(can(distiller, 'knowledge.write'));
 assert(can(distiller, 'knowledge.delete'));
 seed('legacy-mixed', 'session', true);
 assert(can(distiller, 'knowledge.write'));
});

test('the Feishu task tool protects communication writes and preserves reads, drafts and ordinary edits', async () => {
 const task = seed('lark-test', 'cli-lark', true);
 const worker = {task, task_id: task.id, space_id: task.space_id};
 for (const args of [['im', 'messages', 'create'], ['vc', '+meeting-message-send'], ['mail', '+reply', '--confirm-send']]) {
  await assert.rejects(larkTool(worker, {args}), {statusCode: 403});
 }
 for (const args of [['im', '+chat-list'], ['im', 'messages', 'create', '--help'], ['mail', '+draft-create'], ['sheets', '+write'], ['docs', '+update']]) {
  await checkTestDelivery('private', args);
 }
});

test('the first --continue --test forks a live CLI conversation and later continuations stay in it', async t => {
 // Run the registered CLI handler while keeping its queued work out of the scheduler.
 t.mock.timers.enable({apis: ['setImmediate']});
 const key = issueKey('owner', 'continuation');
 const live = seed('live-before-test', 'cli-origin', false);
 async function ask(previous, testing) {
  const reply = await askHandler({url: '/api/cli/ask', headers: {authorization: 'Bearer ' + key},
   body: {prompt: 'continue', continue: previous.id, test: testing}});
  return db.prepare('SELECT * FROM tasks WHERE id=?').get(reply.id);
 }
 const fork = await ask(live, true);
 assert(fork.session_key.startsWith(live.session_key + '~test'));
 assert.equal(JSON.parse(fork.origin).test, true);
 const sameTest = await ask(fork, false);
 assert.equal(sameTest.session_key, fork.session_key);
 assert.equal(JSON.parse(sameTest.origin).test, true);
 const sameLive = await ask(live, false);
 assert.equal(sameLive.session_key, live.session_key);
 assert(!JSON.parse(sameLive.origin).test);
});
