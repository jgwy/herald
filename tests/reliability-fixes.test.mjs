import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-rel-fixes-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 defaultLocale: 'zh-CN',
 publicUrl: 'https://example.invalid',
 timezone: {id: 'Asia/Shanghai', label: 'UTC+8'},
 sharedContext: [['space-a', 'space-b']],
 privacy: {hideSelf: true},
 companyMarkers: {'space-b': ['BetaCorp'], 'space-c': ['GammaCorp']},
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32));

const {db, now} = await import('../core/store.ts');
db.exec('PRAGMA foreign_keys=OFF');
const {nextOccurrence, validateRecurrence, inferLegacyNextWake} = await import('../core/tasks/recurrence.ts');
const {artifactRoutes, createTempDownload, pruneTempDownloads} = await import('../core/api/artifacts.ts');
const {resolveAttachments} = await import('../core/container/files.ts');
const {placeWoken} = await import('../core/conversation/conversation.ts');
const {withLocale}=await import('../core/i18n/server.ts');
const {attachmentNote} = await import('../core/conversation/attachments.ts');
const {undelivered} = await import('../core/conversation/connectors.ts');
const {stripLeadingSilentLines, outboundProblems} = await import('../core/conversation/outbound.ts');
const {chatSiblings} = await import('../core/conversation/conversation.ts');
const {depCacheArgs, depCacheHostEnv} = await import('../core/tasks/dep-cache.ts');
const {sweepGuestInbox} = await import('../core/tasks/maintenance.ts');

test.after(() => { db.close(); rmSync(tmp, {recursive: true, force: true}); });

test('recurrence validation, nextOccurrence, until boundary, and legacy inference', () => {
 const daily = validateRecurrence({kind: 'daily', times: ['09:00', '18:00'], until: '2026-12-27'});
 const from = Date.parse('2026-12-26T02:00:00Z'); // 10:00 UTC+8
 assert.equal(nextOccurrence(daily, from), '2026-12-26T10:00:00.000Z'); // 18:00 UTC+8
 assert.equal(nextOccurrence(daily, Date.parse('2026-12-27T11:00:00Z')), null); // past until

 const weekly = validateRecurrence({kind: 'weekly', days: [1], times: ['09:30']});
 const wNext = nextOccurrence(weekly, Date.parse('2026-12-26T00:00:00Z')); // Sat -> Mon 2026-12-28
 assert.equal(wNext, '2026-12-28T01:30:00.000Z');

 const monthly = validateRecurrence({kind: 'monthly', days: [14], times: ['18:00']});
 assert.equal(nextOccurrence(monthly, Date.parse('2026-12-26T00:00:00Z')), '2027-01-14T10:00:00.000Z');

 assert.throws(() => validateRecurrence({kind: 'daily', times: ['25:00']}));
 assert.equal(inferLegacyNextWake({title: '每天下午17:00和20:00提醒跑操', prompt: ''}, from), '2026-12-26T09:00:00.000Z');
 assert.equal(inferLegacyNextWake({title: '截止2026-12-20每天09:00提醒', prompt: ''}, from), null);
});

test('resolveAttachments splits oversized files and temp download link serves/expires properly', async () => {
 const ws = join(tmp, 'data/spaces/private/workspace');
 mkdirSync(ws, {recursive: true});
 const small = join(ws, 'small.txt');
 const big = join(ws, 'big.bin');
 writeFileSync(small, 'hello');
 writeFileSync(big, Buffer.alloc(1024));
 const task = {id: 't1', space_id: 'private', origin: JSON.stringify({})};

 assert.throws(() => resolveAttachments(task, ['/tmp/x.txt']), /请先复制到 \/workspace\//);
 const res = resolveAttachments(task, ['/workspace/small.txt', '/workspace/big.bin'], 100);
 assert.equal(res.inline.length, 1);
 assert.equal(res.oversized.length, 1);
 assert.equal(res.oversized[0].name, 'big.bin');

 const dl = createTempDownload(res.oversized[0].path, 'big.bin', res.oversized[0].size, 1);
 assert.match(dl.url, /^https:\/\/example\.invalid\/dl\//);
 const app = fastify();
 artifactRoutes(app);
 const ok = await app.inject({url: new URL(dl.url).pathname});
 assert.equal(ok.statusCode, 200);
 assert.equal(ok.rawPayload.length, 1024);

 db.prepare('UPDATE temp_downloads SET expires=? WHERE token=?').run('2020-01-01T00:00:00.000Z', dl.token);
 const exp = await app.inject({url: new URL(dl.url).pathname});
 assert.equal(exp.statusCode, 404);
 assert.equal(pruneTempDownloads(), 1);
 await app.close();
});

test('placeWoken posts fresh group message by default and keeps topic when [话题] is specified', () => {
 const origin = {platform: 'feishu', chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_1', isPrivate: false};
 return import('../core/channel.ts').then(({addChannel}) => {
  addChannel({id: 'feishu', label: 'F', appName: 'F', description: '', scenes: {primary: true}, threads: true, start: () => {}, deliver: async () => null});
  const kept = placeWoken(origin, '[话题] 本条留在话题里');
  assert.equal(kept.origin.threadId, 'omt_1');
  assert.equal(kept.body, '本条留在话题里');
  const main = placeWoken(origin, '发到主群');
  assert.equal(main.origin.threadId, null);
  assert.equal(main.origin.inThread, false);
 });
});

test('attachmentNote warns against guessing when referenced attachment is missing', () => {
 for (const prompt of ['帮我看看 [文件 report.docx]', 'Read [File report.docx]', 'See [Image abc]','请看 [图片 abc]']) {
  const task={id:'no-att-task',space_id:'private',origin:JSON.stringify({implicit:false}),prompt};
  const zh=withLocale('zh-CN',()=>attachmentNote(task));
  assert.match(zh,/【附件缺失】/);
  assert.match(zh,/严禁/);
  assert.match(withLocale('en',()=>attachmentNote(task)),/Missing attachment.*Do not guess/);
 }
});

test('undelivered retries non-idempotent channel when error is retryable (prepare failed)', () => {
 const id = 'out-retry-1';
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,status,attempts,created) VALUES(?,NULL,?,?,'sending',0,?)")
  .run(id, JSON.stringify({platform: 'weixin', configSpace: 'team', chatId: 'u1'}), 'hi', now());
 undelivered({id, task_id: null, origin: JSON.stringify({platform: 'weixin'}), body: 'hi', attempts: 0, created: now()}, 'prepare failed', null, false, true);
 const row = db.prepare('SELECT status, attempts FROM outbox WHERE id=?').get(id);
 assert.equal(row.status, 'pending');
 assert.equal(row.attempts, 1);

 undelivered({id, task_id: null, origin: JSON.stringify({platform: 'weixin'}), body: 'hi', attempts: 5, created: now()}, 'prepare failed', null, false, true);
 assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(id).status, 'failed');
});

test('sweepGuestInbox deletes only >14d inbox entries and keeps uploads intact', async () => {
 const u = join(tmp, 'data/spaces/guest/workspace/u1');
 const oldDir = join(u, 'inbox/old-tag');
 const newDir = join(u, 'inbox/new-tag');
 const uploads = join(u, 'uploads/keep.bin');
 mkdirSync(oldDir, {recursive: true});
 mkdirSync(newDir, {recursive: true});
 mkdirSync(join(u, 'uploads'), {recursive: true});
 const oldFile = join(oldDir, 'a.txt');
 writeFileSync(oldFile, 'old');
 writeFileSync(join(newDir, 'b.txt'), 'new');
 writeFileSync(uploads, 'keep');
 const oldDate = new Date(Date.now() - 20 * 864e5);
 utimesSync(oldFile, oldDate, oldDate);
 utimesSync(oldDir, oldDate, oldDate);

 const removed = await sweepGuestInbox(14);
 assert.equal(removed, 1);
 assert.equal(existsSync(oldDir), false);
 assert.equal(existsSync(newDir), true);
 assert.equal(existsSync(uploads), true);
});

test('stripLeadingSilentLines removes leading silent tags before real content while keeping true silences', () => {
 assert.equal(stripLeadingSilentLines('[静默]\n[静默]\n全部项目已排查完毕，报告如下。'), '全部项目已排查完毕，报告如下。');
 assert.equal(stripLeadingSilentLines('[静默]'), '[静默]');
 assert.equal(stripLeadingSilentLines('这条只是抄送，不需要我回复。\n[静默]'), '这条只是抄送，不需要我回复。\n[静默]');
 assert.equal(stripLeadingSilentLines('[静默]\n这条只是抄送，不用我回复。'), '[静默]\n这条只是抄送，不用我回复。');
 assert.equal(stripLeadingSilentLines('[静默]\n（避免重复发两份。）'), '[静默]\n（避免重复发两份。）');
});

test('depCacheArgs and depCacheHostEnv export extended shared cache env vars and use shared read-only playwright when present', () => {
 const args = depCacheArgs('private');
 assert.ok(args.includes('XDG_CACHE_HOME=/cache/xdg'));
 assert.ok(args.includes('UV_PYTHON_INSTALL_DIR=/cache/uv-python'));
 assert.ok(args.includes('PNPM_STORE_DIR=/cache/pnpm'));
 assert.ok(!args.some(a=>/^(CARGO_HOME|GRADLE_USER_HOME|KERAS_HOME|HF_HOME)=/.test(a)));
 assert.ok(args.includes('R_LIBS_USER=/cache/r-libs'));
 assert.ok(args.includes('PLAYWRIGHT_BROWSERS_PATH=/cache/ms-playwright'));
 assert.ok(args.includes('HF_DATASETS_CACHE=/cache/huggingface/datasets'));
 assert.ok(args.includes('TRITON_CACHE_DIR=/cache/triton'));
 assert.ok(args.includes('NODE_COMPILE_CACHE=/cache/node-compile'));
 assert.ok(!args.some(a => a.startsWith('HF_HOME=')));

 const hostPriv = depCacheHostEnv('private');
 const hostShared = depCacheHostEnv('co-a');
 const hostGuest = depCacheHostEnv('guest');
 const workerDir=args[1].split(':')[0];
 for(const env of [hostPriv,hostShared,hostGuest]){
  assert.ok(env.UV_CACHE_DIR.startsWith(join(process.env.HERALD_DATA,'control')+'/'));
  assert.ok(!Object.values(env).some(path=>path.startsWith(workerDir+'/')));
  assert.equal(env.HF_DATASETS_CACHE,join(env.UV_CACHE_DIR,'..','huggingface','datasets'));
 }
 assert.equal(new Set([hostPriv,hostShared,hostGuest].map(env=>env.UV_CACHE_DIR)).size,3);
 assert.notEqual(depCacheHostEnv('co-a','one').NODE_COMPILE_CACHE,depCacheHostEnv('co-a','two').NODE_COMPILE_CACHE);

 const sharedPw = join(process.env.HERALD_DATA, 'tools', 'ms-playwright');
 mkdirSync(sharedPw, {recursive: true});
 const args2 = depCacheArgs('guest');
 assert.ok(args2.includes('PLAYWRIGHT_BROWSERS_PATH=/opt/tools/ms-playwright'));
 assert.equal(depCacheHostEnv('guest').PLAYWRIGHT_BROWSERS_PATH, sharedPw);
});

test('outboundProblems allows peerSpaces, soft runtime/model words, and backticked silent markers while blocking secrets and markers', () => {
 withLocale('en',()=>{
  const to = {configSpace:'space-a',chatId:'c1'};
  assert.deepEqual(outboundProblems(to,'I run on Claude.'),[]);
  assert.deepEqual(outboundProblems(to,'The project supports Claude.'),[]);
  assert.deepEqual(outboundProblems(to,'【Hand-over】Notes'),['internal marker or rule']);
 });
 assert.deepEqual(outboundProblems({configSpace: 'space-a', chatId: 'c1'}, 'BetaCorp 合作正常', '', ['space-b']), []);
 assert.deepEqual(outboundProblems({configSpace: 'space-a', chatId: 'c1'}, 'GammaCorp 合作正常', '', ['space-c']), ['其他公司的名称（GammaCorp）']);
 assert.deepEqual(outboundProblems({configSpace: 'space-a', chatId: 'c1'}, '排查了隔离容器里的进程', '', []), []);
 assert.deepEqual(outboundProblems({configSpace: 'space-a', chatId: 'c1'}, '我的隔离容器没挂载', '', []), []);
 assert.deepEqual(outboundProblems({configSpace: 'space-a', chatId: 'c1'}, '文档里提到 `[静默]` 标记', '', []), []);
 assert.ok(outboundProblems({configSpace: 'space-a', chatId: 'c1'}, '这里应该 [静默]', '', []).includes('自述的规则推理'));
});

test('chatSiblings excludes handedTo tasks and tasks with the same messageId', () => {
 const origin = {platform: 'chat', appId: 'app', chatId: 'oc_sib', senderId: 'person', isOwner: true};
 const mk = (id, msgId, extra = {}) => db.prepare(
  "INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved) VALUES(?,?,?,?,?,?,?,?,?,?)",
 ).run(id, 'space-a', 't', 'p', 'running', 'work', JSON.stringify({...origin, messageId: msgId, ...extra}), now(), now(), now());
 mk('sib-src', 'm-1', {handedTo: 'sib-dst'});
 mk('sib-same-msg', 'm-2');
 mk('sib-other', 'm-3');
 mk('sib-different-person', 'm-4', {senderId: 'other'});
 const got = chatSiblings({id: 'sib-dst', space_id: 'space-a', mode: 'work', approved: now()}, {...origin, messageId: 'm-2'});
 assert.deepEqual(got.map(x => x.id), ['sib-other']);
});
