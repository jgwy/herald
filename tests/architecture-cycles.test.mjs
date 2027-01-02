import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test, {after} from 'node:test';
import {analyzeCoreCycles} from '../scripts/check-cycles.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const dir = mkdtempSync(join(tmpdir(), 'herald-arch-cycles-'));
process.env.HERALD_DATA = join(dir, 'data');
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}, defaultLocale: 'zh-CN', extensions: []});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {DomainEventBus, domainEvents} = await import('../core/events/bus.ts');
const {db, now, event, publishTaskState, listeners, saveCredential, setSetting, setUserMeta} = await import('../core/store.ts');
const {initEventSubscribers} = await import('../core/events/subscribers.ts');
const {addChannel} = await import('../core/channel.ts');
const {extensions, readExtension, register, unregister} = await import('../core/extension-loader.ts');
const {CAPABILITIES, can} = await import('../core/access/policy.ts');
const {noticeOwner, setHarnessOwnerNotifier} = await import('../core/harness-state.ts');

after(() => {
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('core/db/*, core/store.ts, core/events/*, extensions, auth/access/team policy, and harness modules are cycle-free', () => {
 const report = analyzeCoreCycles(REPO_ROOT);
 assert.ok(report.fileCount >= 150, `Expected full core/ scan (>=150 files), got ${report.fileCount}`);

 // 1. core/db/events.ts must have 0 cycles and only depend on pure db primitives + DomainEventBus.
 assert.equal(report.isInCycle('core/db/events.ts'), false, 'core/db/events.ts must not participate in any runtime cycle');
 assert.equal(report.cyclesInvolving('core/db/events.ts').length, 0);
 const eventDeps = report.graph.get('core/db/events.ts') || [];
 for (const dep of eventDeps) {
  assert.ok(
   dep.startsWith('core/db/') || dep === 'core/events/bus.ts',
   `core/db/events.ts must not statically import upper-layer module: ${dep}`,
  );
 }

 // 2. core/events/bus.ts and core/extension-types.ts must be pure leaves with zero internal core/ runtime dependencies.
 assert.deepEqual(report.graph.get('core/events/bus.ts'), []);
 assert.equal(report.isInCycle('core/events/bus.ts'), false);
 assert.equal(report.isInCycle('core/events/subscribers.ts'), false);
 assert.deepEqual(report.graph.get('core/extension-types.ts'), []);
 assert.equal(report.isInCycle('core/extension-types.ts'), false, 'core/extension-types.ts must not be in any cycle');
 assert.equal(report.cyclesInvolving('core/extension-types.ts').length, 0);

 // 3. Persistence, extension, auth/access/team-policy, and harness layers are cycle-free.
 assert.equal(report.isInCycle('core/store.ts'), false, 'core/store.ts must not be in any cycle');
 for (const file of report.graph.keys()) {
  if (file.startsWith('core/db/') || file.startsWith('core/events/') || file.startsWith('core/access/')) {
   assert.equal(report.isInCycle(file), false, `${file} must not be in any cycle`);
  }
 }
 const cycleFreeFiles = [
  'core/extension-types.ts',
  'core/extension-hooks.ts',
  'core/extension-loader.ts',
  'core/extension-start.ts',
  'core/extensions.ts',
  'core/auth/guard.ts',
  'core/auth/actor.ts',
  'core/team/policy.ts',
  'core/harness-registry.ts',
  'core/harness-state.ts',
  'core/harness-failover.ts',
  'core/harness-view.ts',
  'core/harness.ts',
 ];
 for (const file of cycleFreeFiles) {
  assert.equal(report.isInCycle(file), false, `${file} must not be in any cycle`);
  assert.equal(report.cyclesInvolving(file).length, 0, `${file} must not appear in any DFS cycle`);
 }
 assert.equal(report.sccs.find(s => s.includes('core/extension-hooks.ts')), undefined, 'extension SCC must be completely eliminated');

 // 4. Lock cycle regression upper bounds (before Wave1-A: 54 nodes, 44 back-edge cycles; before Wave2-C: 49 nodes, 35 back-edge cycles).
 assert.ok(report.sccs.length <= 1, `Expected <= 1 SCC in core/, got ${report.sccs.length}`);
 assert.ok(report.nodesInCycles <= 17, `Expected <= 17 cyclic nodes in core/, got ${report.nodesInCycles}`);
 assert.ok(report.backEdgeCycles.length <= 13, `Expected <= 13 DFS back-edge cycles in core/, got ${report.backEdgeCycles.length}`);
});

test('extension permissions follow registration, including failed imports and hot replacement', async () => {
 const {swapExtension}=await import('../core/extension-start.ts');
 const sdk=new URL('../core/sdk.ts',import.meta.url).href;
 function stage(version,capability='example.read',invalid=false){
  const path=join(dir,version,'example');
  mkdirSync(path,{recursive:true});
  writeFileSync(join(path,'extension.json'),JSON.stringify({name:'example',version,herald:'*',description:'fixture'}));
  writeFileSync(join(path,'index.mjs'),`
   import {defineCapabilities} from ${JSON.stringify(sdk)};
   await Promise.resolve();
   defineCapabilities({${JSON.stringify(capability)}: {who:'member',check:()=>${JSON.stringify(version)}}});
   ${invalid?'throw Error("failed import");':''}
   export default {};
  `);
  return readExtension(path);
 }
 await assert.rejects(stage('1.0.0','example.read',true),/failed import/);
 assert.equal(CAPABILITIES['example.read'],undefined);
 const [first,second]=await Promise.all([stage('1.1.0','one.read'),stage('1.1.1','two.read')]);
 register(first);
 assert.ok(CAPABILITIES['one.read']);
 assert.equal(CAPABILITIES['two.read'],undefined);
 unregister(first);
 register(second);
 assert.equal(CAPABILITIES['one.read'],undefined);
 assert.ok(CAPABILITIES['two.read']);
 unregister(second);
 const old=await stage('1.0.1');
 assert.equal(CAPABILITIES['example.read'],undefined);
 register(old);
 try{
  const next=await stage('1.0.2');
  assert.equal(can({},'example.read'),'1.0.1');
  assert.equal(await swapExtension('example',next),'');
  assert.equal(can({},'example.read'),'1.0.2');
  const colliding=await stage('1.0.3','message.send');
  await assert.rejects(swapExtension('example',colliding),/权限名已存在/);
  assert.equal(can({},'example.read'),'1.0.2');
  const broken=await stage('1.0.4');
  broken.start=()=>{throw Error('failed activation');};
  await assert.rejects(swapExtension('example',broken),/failed activation/);
  assert.equal(can({},'example.read'),'1.0.2');
 }finally{unregister(extensions.find(e=>e.name==='example'));}
 assert.equal(CAPABILITIES['example.read'],undefined);
});

test('harness noticeOwner works without circular imports', () => {
 // noticeOwner supports custom notifier injection and direct supervisor outbox fallback.
 const custom = [];
 setHarnessOwnerNotifier((taskId, text) => custom.push([taskId, text]));
 try {
  noticeOwner('t-custom', 'custom notice');
  assert.deepEqual(custom, [['t-custom', 'custom notice']]);
 } finally {
  setHarnessOwnerNotifier(null);
 }

 setSetting('supervisor', {spaceId: 'private', kind: 'mockim', appId: 'sup-app'});
 saveCredential('private', 'mockim', {enabled: true, appId: 'sup-app', ownerId: 'ou-owner', privateChatId: 'pc-owner'});
 const taskId = 'arch-harness-notice-1';
 db.prepare(`INSERT OR REPLACE INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
  VALUES(?,'private','Harness Notice','Prompt','running','work',?,?,?)`)
  .run(taskId, JSON.stringify({platform: 'mockim', configSpace: 'private', appId: 'sup-app', chatId: 'grp-h'}), now(), now());
 noticeOwner(taskId, 'Model key rejected');
 const rows = db.prepare("SELECT origin, body, kind FROM outbox WHERE task_id=? AND kind='notice'").all(taskId);
 assert.equal(rows.length, 1);
 assert.equal(rows[0].body, 'Model key rejected');
 assert.equal(JSON.parse(rows[0].origin).privateOnly, true);
 saveCredential('private', 'mockim', {enabled:true,appId:'new-bot',ownerId:'new-owner',privateChatId:'new-dm'});
 noticeOwner(taskId, 'Rejected again');
 assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE task_id=?").get(taskId).n,1);
});

test('DomainEventBus isolates throwing and rejecting subscribers and supports idempotent unsubscribe', async () => {
 const bus = new DomainEventBus();
 const seen = [];
 const errors = [];
 bus.setErrorHandler((name, err) => errors.push([name, err instanceof Error ? err.message : String(err)]));

 const offBadSync = bus.onEventWrite(() => {
  throw new Error('sync boom');
 });
 bus.onEventWrite(async () => {
  throw new Error('async boom');
 });
 const offGood = bus.onEventWrite(payload => {
  seen.push(`${payload.kind}:${payload.message}`);
 });

 bus.emit('eventWrite', {kind: 'system', message: 'first', spaceId: null, taskId: null, ts: now()});
 await new Promise(resolve => setImmediate(resolve));

 assert.deepEqual(seen, ['system:first']);
 assert.deepEqual(errors, [['eventWrite', 'sync boom'], ['eventWrite', 'async boom']]);

 offBadSync();
 offBadSync(); // idempotent
 offGood();
 bus.emit('eventWrite', {kind: 'system', message: 'second', spaceId: null, taskId: null, ts: now()});
 assert.deepEqual(seen, ['system:first']);
});

test('event() persists to DB, isolates failing listeners/subscribers, and dispatches owner notices and task events', () => {
 // Calling initEventSubscribers multiple times must be strictly idempotent (no duplicate alerts or task events).
 initEventSubscribers();
 initEventSubscribers();

 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('owner','Owner','owner',?,?)").run(now(), now());
 setUserMeta('owner', 'language', {locale: 'zh-CN'});
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('acme','ACME','company',?)").run(now());

 addChannel({id: 'mockim', label: 'MockIM', scenes: {}, config: {save: 'bot'}, ownerDM: true, start() {}, deliver: async () => 'om'});
 setSetting('supervisor', {spaceId: 'private', kind: 'mockim', appId: 'sup-app'});
 saveCredential('private', 'mockim', {enabled: true, appId: 'sup-app', ownerId: 'ou-owner', privateChatId: 'pc-owner'});
 saveCredential('acme', 'mockim', {enabled: true, appId: 'acme-app', ownerId: 'ou-acme'});

 // Add a throwing SSE listener and a throwing domain subscriber — DB write and healthy subscribers must still succeed.
 const badListener = () => { throw new Error('broken sse'); };
 const received = [];
 const goodListener = (kind, space, taskId) => received.push([kind, space, taskId]);
 listeners.add(badListener);
 listeners.add(goodListener);
 const offBadSub = domainEvents.onEventWrite(() => { throw new Error('broken bus subscriber'); });
 const notices = [];
 const offNotice = domainEvents.onTaskNotice(n => notices.push(n));
 const extSeen = [];
 extensions.push({name: 'arch-observer', onTaskEvent: ev => { extSeen.push(ev); }});

 try {
  // Task 1: global private task -> supervisor privateOnly alert on question + task state event.
  const t1 = 'arch-task-1';
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
   VALUES(?,'private','Supervisor Notice','Prompt','running','work',?,?,?)`)
   .run(t1, JSON.stringify({platform: 'mockim', configSpace: 'private', appId: 'sup-app', chatId: 'group-1'}), now(), now());

  event('running', 'Task started', 'private', t1);
  assert.equal(db.prepare('SELECT message FROM events WHERE task_id=? AND kind=?').get(t1, 'running').message, 'Task started');
  assert.equal(extSeen.filter(e => e.taskId === t1).length, 1);
  assert.equal(extSeen.at(-1).type, 'task.running');

  event('question', 'A task is waiting for your answer.', 'private', t1);
  const supOutbox = db.prepare("SELECT origin, body FROM outbox WHERE task_id=? AND kind='notice'").all(t1);
  assert.equal(supOutbox.length, 1, 'idempotent subscribers must queue exactly one notice');
  assert.equal(JSON.parse(supOutbox[0].origin).privateOnly, true);
  assert.match(supOutbox[0].body, /Supervisor Notice/);

  // Announced option suppresses duplicate owner notice.
  event('question', 'A task is waiting for your answer.', 'private', t1, {announced: true});
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE task_id=? AND kind='notice'").get(t1).n, 1);

  // Task 2: company task -> company bot ownerDM alert on blocked, throttled on duplicate.
  const t2 = 'arch-task-2';
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
   VALUES(?,'acme','Company Block','Prompt','blocked','work',?,?,?)`)
   .run(t2, JSON.stringify({platform: 'mockim', configSpace: 'acme', appId: 'acme-app', chatId: 'acme-grp'}), now(), now());

  event('blocked', 'Task needs attention.', 'acme', t2);
  event('blocked', 'Task needs attention.', 'acme', t2); // throttled
  const coOutbox = db.prepare("SELECT origin, body FROM outbox WHERE task_id=? AND kind='notice'").all(t2);
  assert.equal(coOutbox.length, 1, 'blocked alert should route once and throttle duplicates');
  assert.equal(JSON.parse(coOutbox[0].origin).ownerDM, true);
  assert.equal(JSON.parse(coOutbox[0].origin).appId, 'acme-app');

  // publishTaskState directly triggers extension hook synchronously.
  db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(t1);
  publishTaskState(t1);
  assert.equal(extSeen.at(-1).type, 'task.completed');
  assert.equal(extSeen.at(-1).taskId, t1);
  assert.equal(notices.length, 2);
  assert.ok(received.some(([k, , id]) => k === 'running' && id === t1));
 } finally {
  listeners.delete(badListener);
  listeners.delete(goodListener);
  offBadSub();
  offNotice();
  extensions.pop();
 }
});

test('standalone callers importing only core/store.ts lazily wire subscribers synchronously without core/main.ts', () => {
 const subDir = mkdtempSync(join(tmpdir(), 'herald-arch-lazy-'));
 const keyFile = join(subDir, 'key');
 writeFileSync(keyFile, randomBytes(32), {mode: 0o600});
 try {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
   import {db, now, event, publishTaskState, saveCredential, setSetting, setUserMeta} from './core/store.ts';
   import {addChannel} from './core/channel.ts';
   import {extensions} from './core/extension-loader.ts';
   db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('owner','Owner','owner',?,?)").run(now(), now());
   setUserMeta('owner', 'language', {locale: 'en'});
   addChannel({id: 'lazyim', label: 'LazyIM', scenes: {}, config: {save: 'bot'}, start() {}, deliver: async () => 'om'});
   setSetting('supervisor', {spaceId: 'private', kind: 'lazyim', appId: 'sup'});
   saveCredential('private', 'lazyim', {enabled: true, appId: 'sup', ownerId: 'owner', privateChatId: 'pc-lazy'});
   db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('lazy-t','private','Lazy Title','Prompt','running','work',?,?,?)")
    .run(JSON.stringify({platform: 'lazyim', configSpace: 'private', appId: 'sup', chatId: 'grp'}), now(), now());
   const seen = [];
   extensions.push({name: 'lazy-ext', onTaskEvent: ev => seen.push(ev.type + ':' + ev.taskId)});
   event('question', '任务有问题等待你回答', 'private', 'lazy-t');
   publishTaskState('lazy-t');
   const notices = db.prepare("SELECT body FROM outbox WHERE task_id='lazy-t' AND kind='notice'").all().map(r => r.body);
   console.log(JSON.stringify({seen, notices}));
   db.close();
  `], {
   cwd: REPO_ROOT,
   encoding: 'utf8',
   env: {
    ...process.env,
    HERALD_DATA: join(subDir, 'data'),
    HERALD_KEY: keyFile,
    HERALD_PROFILE: JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}, defaultLocale: 'zh-CN', extensions: []}),
   },
  });
  const parsed = JSON.parse(out.trim().split('\n').at(-1));
  assert.deepEqual(parsed.seen, ['task.running:lazy-t']);
  assert.equal(parsed.notices.length, 1);
  assert.match(parsed.notices[0], /waiting for your answer/);
 } finally {
  rmSync(subDir, {recursive: true, force: true});
 }
});


test('an old cleanup cannot remove a newer generation of default event subscribers',()=>{
 const off=initEventSubscribers();
 off();
 initEventSubscribers();
 off();
 assert.equal(domainEvents.listenerCount('ownerAlert'),1);
 assert.equal(domainEvents.listenerCount('taskState'),1);
 domainEvents.clear();
 publishTaskState('unrelated');
 assert.equal(domainEvents.listenerCount('ownerAlert'),1);
 assert.equal(domainEvents.listenerCount('taskState'),1);
});
