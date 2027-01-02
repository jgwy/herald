import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root = fs.mkdtempSync(join(tmpdir(), 'herald-start-errors-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Herald'},
 mode: 'personal',
 owner: {name: 'Owner'},
 defaultLocale: 'zh-CN',
 extensions: [],
});
fs.writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
fs.mkdirSync(join(process.env.HERALD_DATA, 'control'), {recursive: true});
fs.writeFileSync(join(process.env.HERALD_DATA, 'control', 'worker-ready'), '1');

// Keep the real scheduler start path, DB, attachments, and prompt builders; isolate only
// Docker subprocesses and root-only chown so every stage runs identically on non-root hosts.
const original = {execFile: childProcess.execFile, spawn: childProcess.spawn, chownSync: fs.chownSync};
const dockerCalls = [];
let failDockerRun = false;
let onRun;
let failPrepare = false;
let failDriverSpawn = false;
childProcess.execFile = (bin, args, ...rest) => {
 assert.equal(bin, 'docker');
 dockerCalls.push(args);
 const cb = rest.at(-1);
 if (args[0] === 'run') onRun?.();
 if (failDockerRun && args[0] === 'run') cb(new Error('docker run failed'));
 else cb(null, '', '');
};
childProcess.spawn = (bin, args) => {
 const child = Object.assign(new EventEmitter(), {
  pid: 424242,
  stdin: {end() {}},
  stdout: new EventEmitter(),
  stderr: new EventEmitter(),
 });
 if (bin === 'docker' && args[0] === 'exec') {
  setImmediate(() => child.emit('close', failPrepare ? 1 : 0));
  return child;
 }
 if (bin === '/usr/local/bin/node' && failDriverSpawn) {
  setImmediate(() => child.emit('error', new Error('spawn ENOENT')));
  return child;
 }
 return child;
};
fs.chownSync = () => {};
syncBuiltinESMExports();

const {db, now, setSetting} = await import('../core/store.ts');
const {withLocale} = await import('../core/i18n/server.ts');
const {harnesses} = await import('../core/harness-registry.ts');
const {webUploadDir, webUploadUrl} = await import('../core/conversation/attachments.ts');
const {running} = await import('../core/tasks/lifecycle.ts');
const {startFailureMessage, startTaskInner} = await import('../core/tasks/start.ts');

after(() => {
 running.clear();
 Object.assign(childProcess, {execFile: original.execFile, spawn: original.spawn});
 fs.chownSync = original.chownSync;
 syncBuiltinESMExports();
 try { db.close(); } catch {}
 fs.rmSync(root, {recursive: true, force: true});
});

test('startFailureMessage maps every start stage accurately in both locales', () => {
 withLocale('zh-CN', () => {
  assert.equal(startFailureMessage('attachments', 'host', 'Antigravity'), '无法加载本轮上传的图片，请重新上传');
  assert.equal(startFailureMessage('attachments', 'container', 'OpenCode'), '无法加载本轮上传的图片，请重新上传');
  assert.equal(startFailureMessage('prompt', 'host', 'Antigravity'), '准备任务上下文失败');
  assert.equal(startFailureMessage('prepare', 'host', 'Antigravity'), 'Antigravity 工具容器准备失败');
  assert.equal(startFailureMessage('prepare', 'container', 'OpenCode'), '执行容器启动失败');
  assert.equal(startFailureMessage('driver', 'host', 'Antigravity'), 'Antigravity 执行器启动失败');
  assert.equal(startFailureMessage('container', 'host', 'Antigravity'), 'Antigravity 工具容器启动失败');
  assert.equal(startFailureMessage('container', 'container', 'OpenCode'), '执行容器启动失败');
 });
 withLocale('en', () => {
  assert.equal(startFailureMessage('attachments', 'host', 'Antigravity'), 'Could not load uploaded images. Upload them again.');
  assert.equal(startFailureMessage('attachments', 'container', 'OpenCode'), 'Could not load uploaded images. Upload them again.');
  assert.equal(startFailureMessage('prompt', 'host', 'Antigravity'), 'Could not prepare the task prompt.');
  assert.equal(startFailureMessage('prepare', 'host', 'Antigravity'), 'Could not prepare the Antigravity tool container.');
  assert.equal(startFailureMessage('prepare', 'container', 'OpenCode'), 'The task container failed to start.');
  assert.equal(startFailureMessage('driver', 'host', 'Antigravity'), 'Could not start the Antigravity executor.');
  assert.equal(startFailureMessage('container', 'host', 'Antigravity'), 'Could not start the Antigravity tool container.');
  assert.equal(startFailureMessage('container', 'container', 'OpenCode'), 'The task container failed to start.');
 });
});

test('startTaskInner surfaces attachment, prompt, container, prepare, and driver failures accurately and cleans up worker_tokens', async () => {
 const stubDir = join(root, 'stub-harness');
 fs.mkdirSync(stubDir, {recursive: true});
 let failPromptInput = false;
 let tokenSeenDuringPrompt = 0;
 const tokenCount = id => db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get(id).n;
 harnesses.set('stub-container', {
  id: 'stub-container',
  label: 'StubContainer',
  description: 'Stub',
  dir: stubDir,
  launch: {where: 'container', runner: 'run.mjs'},
  ready: () => ({ok: true}),
  hasSession: () => false,
  input(task) {
   if (failPromptInput) {
    tokenSeenDuringPrompt = tokenCount(task.id);
    throw Object.assign(new TypeError('forged internal leak'), {userFacing: true});
   }
   return {};
  },
  status: () => ({}),
 });
 harnesses.set('stub-host', {
  id: 'stub-host',
  label: 'StubHost',
  description: 'Stub host',
  dir: stubDir,
  launch: {where: 'host', driver: join(stubDir, 'driver.mjs')},
  ready: () => ({ok: true}),
  hasSession: () => false,
  status: () => ({}),
 });
 setSetting('harnesses', {order: ['stub-container', 'stub-host']});
 fs.mkdirSync(join(process.env.HERALD_DATA, 'spaces', 'private', 'workspace'), {recursive: true});
 fs.mkdirSync(webUploadDir('private'), {recursive: true});

 const insertTask = (id, origin) => {
  const ts = now();
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,mode,status,approved,attempts,origin,created,updated)
   VALUES(?,'private','t','p','work','queued',1,0,?,?,?)`).run(id, JSON.stringify(origin), ts, ts);
  return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 };

 // 1. Valid webUploadUrl whose file is missing on disk -> attachments stage error, token cleaned, no pointless docker rm.
 dockerCalls.length = 0;
 const missingUrl = webUploadUrl('private', '12345678-1234-4123-8123-123456789abc.png');
 const missingImgTask = insertTask('t-missing-img', {
  platform: 'dashboard', isOwner: true, webImages: [{url: missingUrl, name: 'missing.png'}],
 });
 assert.equal(await startTaskInner('private', missingImgTask), false);
 const afterMissing = db.prepare('SELECT status, error, attempts FROM tasks WHERE id=?').get('t-missing-img');
 assert.equal(afterMissing.status, 'blocked');
 assert.equal(afterMissing.attempts, 1);
 assert.equal(afterMissing.error, '无法加载本轮上传的图片，请重新上传');
 assert.equal(tokenCount('t-missing-img'), 0);
 assert.equal(dockerCalls.length, 0);

 // 2. Invalid/cross-space webImages URL -> also surfaces attachments stage error cleanly without invoking docker rm.
 dockerCalls.length = 0;
 const invalidImgTask = insertTask('t-invalid-img', {
  platform: 'dashboard', isOwner: true, webImages: [{url: webUploadUrl('other', '12345678-1234-4123-8123-123456789abc.png'), name: 'foreign.png'}],
 });
 assert.equal(await startTaskInner('private', invalidImgTask), false);
 const afterInvalid = db.prepare('SELECT status, error, attempts FROM tasks WHERE id=?').get('t-invalid-img');
 assert.equal(afterInvalid.status, 'blocked');
 assert.equal(afterInvalid.attempts, 1);
 assert.equal(afterInvalid.error, '无法加载本轮上传的图片，请重新上传');
 assert.equal(tokenCount('t-invalid-img'), 0);
 assert.equal(dockerCalls.length, 0);

 // 3. Prompt-stage failure (throwing harness input builder with duck-typed userFacing) -> never leaks forged error,
 //    reports prompt preparation error, cleans up the already-written worker_tokens, and skips docker rm.
 dockerCalls.length = 0;
 failPromptInput = true;
 try {
  const promptTask = insertTask('t-bad-prompt', {platform: 'dashboard', isOwner: true});
  assert.equal(await startTaskInner('private', promptTask), false);
  const afterPrompt = db.prepare('SELECT status, error, attempts FROM tasks WHERE id=?').get('t-bad-prompt');
  assert.equal(tokenSeenDuringPrompt, 1);
  assert.equal(afterPrompt.status, 'blocked');
  assert.equal(afterPrompt.attempts, 1);
  assert.equal(afterPrompt.error, '准备任务上下文失败');
  assert.equal(tokenCount('t-bad-prompt'), 0);
  assert.equal(dockerCalls.length, 0);
 } finally {
  failPromptInput = false;
 }

 // 4. Container harness docker run failure -> reports container failure and cleans up both token and container.
 dockerCalls.length = 0;
 failDockerRun = true;
 try {
  const containerTask = insertTask('t-container-fail', {platform: 'dashboard', isOwner: true});
  assert.equal(await startTaskInner('private', containerTask), false);
  const afterContainer = db.prepare('SELECT status, error, attempts FROM tasks WHERE id=?').get('t-container-fail');
  assert.equal(afterContainer.status, 'blocked');
  assert.equal(afterContainer.attempts, 1);
  assert.equal(afterContainer.error, '执行容器启动失败');
  assert.equal(tokenCount('t-container-fail'), 0);
  assert.deepEqual(dockerCalls.map(a => a[0]), ['run', 'rm']);
 } finally {
  failDockerRun = false;
 }

 // A cancellation while Docker is starting wins. No stale token or watcher survives.
 dockerCalls.length = 0;
 const cancelled = insertTask('t-cancel-run', {platform:'dashboard',isOwner:true});
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run('old',cancelled.id,'private',Date.now()+60000);
 let oldTokens;
 onRun = () => {
  oldTokens = db.prepare("SELECT count(*) n FROM worker_tokens WHERE token='old'").get().n;
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(cancelled.id);
 };
 try {
  assert.equal(await startTaskInner('private',cancelled),false);
  assert.equal(oldTokens,0);
  assert.equal(tokenCount(cancelled.id),0);
  assert.equal(running.has(cancelled.id),false);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(cancelled.id).status,'cancelled');
  assert.deepEqual(dockerCalls.map(a=>a[0]),['run','rm']);
 } finally { onRun=undefined; }

 // 5. Host harness prepare failure -> reports tool container prepare failure and removes the started tool container.
 setSetting('harnesses', {order: ['stub-host', 'stub-container']});
 dockerCalls.length = 0;
 failPrepare = true;
 try {
  const prepTask = insertTask('t-host-prepare-fail', {platform: 'dashboard', isOwner: true});
  assert.equal(await startTaskInner('private', prepTask), false);
  const afterPrep = db.prepare('SELECT status, error, attempts FROM tasks WHERE id=?').get('t-host-prepare-fail');
  assert.equal(afterPrep.status, 'blocked');
  assert.equal(afterPrep.attempts, 1);
  assert.equal(afterPrep.error, 'StubHost 工具容器准备失败');
  assert.equal(tokenCount('t-host-prepare-fail'), 0);
  assert.deepEqual(dockerCalls.map(a => a[0]), ['run', 'rm']);
 } finally {
  failPrepare = false;
 }

 // 6. Host harness driver spawn error -> emits localized executor failure event instead of container start failure.
 dockerCalls.length = 0;
 failDriverSpawn = true;
 try {
  const driverTask = insertTask('t-host-driver-err', {platform: 'dashboard', isOwner: true});
  assert.equal(await startTaskInner('private', driverTask), true);
  await new Promise(resolve => setImmediate(resolve));
  const errEvent = db.prepare("SELECT message FROM events WHERE task_id=? AND kind='error' ORDER BY id DESC LIMIT 1").get('t-host-driver-err');
  assert.equal(errEvent?.message, 'StubHost 执行器启动失败');
 } finally {
  failDriverSpawn = false;
  running.delete('t-host-driver-err');
 }
});
