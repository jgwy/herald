import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after} from 'node:test';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-cli-admission-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'en'});
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
await import('../channels/cli/guest.ts');
const {db, now} = await import('../core/store.ts');
const {cliRoutes, issueKey} = await import('../channels/cli/server.ts');
const {quiescent} = await import('../core/tasks/scheduler.ts');
const app = fastify();
let revokeDuringCheck;
app.addHook('onRoute', route => {
 if (route.url !== '/api/cli/ask') return;
 const ask = route.handler;
 route.handler = function (req, reply) {
  const pending = ask.call(this, req, reply);
  revokeDuringCheck?.();
  return pending;
 };
});
cliRoutes(app);
await app.ready();
after(async () => {
 await app.close();
 db.close();
 rmSync(root, {recursive: true, force: true});
});

function account(id, role, daily) {
 db.prepare("INSERT INTO cli_users(id,name,role,status,daily,created) VALUES(?,?,?,'active',?,?)").run(id,id,role,daily,now());
 const workspace = join(root,'spaces','guest','workspace',id);
 mkdirSync(workspace, {recursive: true});
 writeFileSync(join(workspace, 'previous.txt'), 'previous');
 const key = issueKey(id, 'test');
 const ask = text => app.inject({
  method: 'POST', url: '/api/cli/ask', headers: {authorization: 'Bearer ' + key},
  payload: {prompt: text, uploaded: ['previous.txt'], files: [{name: 'note.txt', data: Buffer.from(text).toString('base64')}]},
 });
 return {ask, workspace};
}

for (const [role, daily, error] of [['visitor', 5, /in progress/], ['friend', 1, /Daily request limit/]]) {
 test('a concurrent pair shares one remaining ' + (role === 'visitor' ? 'active slot' : 'daily request'), async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {ask, workspace} = account(role, role, daily);
  await quiescent(async () => {
   const replies = await Promise.all([ask('first'), ask('second')]);
   assert.deepEqual(replies.map(r => r.statusCode).sort(), [200, 429]);
   assert.match(replies.find(r => r.statusCode === 429).json().message, error);
   const accepted = replies.find(r => r.statusCode === 200).json();
   const task = db.prepare("SELECT prompt FROM tasks WHERE json_extract(origin,'$.cliUser')=?").all(role);
   assert.equal(task.length, 1);
   assert.equal(readdirSync(join(workspace, 'inbox')).length, 1);
   const note = readFileSync(join(workspace, accepted.files[0].slice('/workspace/'.length)), 'utf8');
   assert.ok(task[0].prompt.endsWith(note));
   assert.equal(accepted.files[1], '/workspace/previous.txt');
   assert.equal(readFileSync(join(workspace,'previous.txt'), 'utf8'), 'previous');
   await new Promise(setImmediate);
  });
 });
}

test('an account disabled while its disk usage is checked leaves no task or inline attachment', async () => {
 const {ask, workspace} = account('pending-revoke', 'visitor', 5);
 revokeDuringCheck = () => db.prepare("UPDATE cli_users SET status='revoked' WHERE id='pending-revoke'").run();
 try {
  const res = await ask('revoked');
  assert.equal(res.statusCode, 403);
  assert.throws(()=>readdirSync(join(workspace, 'inbox')),{code:'ENOENT'});
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.cliUser')='pending-revoke'").get().n, 0);
 } finally {
  revokeDuringCheck = null;
 }
});
