import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'prod-painpoints-mem-ci-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.HERALD_PROFILE = JSON.stringify({
 mode: 'team',
 agent: {name: 'Helper'},
 owner: {name: 'Owner'},
 extensions: [],
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, now} = await import('../core/store.ts');
const {recordEpisode, keywords, memoryFor, recall} = await import('../core/knowledge/memory.ts');
const {kbWrite, kbSearch} = await import('../core/knowledge/kb.ts');
const {taskVisibility} = await import('../core/auth/guard.ts');
const {webHistoryFilter, webTaskVisible} = await import('../core/auth/web-task.ts');
const {placeReply, receiptReminder} = await import('../core/conversation/conversation.ts');
const {addChannel} = await import('../core/channel.ts');

after(() => {
 db.close();
 rmSync(root, {recursive: true, force: true});
});

const repoRoot = resolve(import.meta.dirname, '..');
const space = 'co-alpha';
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space, 'Alpha', now());
const baseOrigin = {platform: 'chat', appId: 'app-1', chatId: 'chat-1', configSpace: space, senderId: 'u1', senderName: '张三'};

function seedEpisode(id, title, prompt, result, extraOrigin = {}, created = now()) {
 const origin = {...baseOrigin, ...extraOrigin};
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,'qa',?,?,?,?)")
  .run(id, space, title, prompt, 'complete', JSON.stringify(origin), result, created, created);
 recordEpisode(id);
}

test('1. episodes_fts drives 3+ char retrieval and 2-char Chinese words survive keywords() and hit recall/kbSearch', () => {
 // Long English tokens must not evict 2-char Chinese words (预算, 飞书, 部署, 张三).
 const noisyMsg = Array.from({length: 18}, (_, i) => `identifier_long_token_${i}`).join(' ') + ' 预算 飞书 部署 张三';
 const kws = keywords(noisyMsg);
 assert.equal(kws.length, 14);
 for (const word of ['预算', '飞书', '部署', '张三']) {
  assert.ok(kws.includes(word), `keywords() must retain 2-char word: ${word} (got ${JSON.stringify(kws)})`);
 }
 // Short keyword lists must still include two-character Chinese words.
 assert.ok(kws.slice(0, 6).some(w => ['预算', '飞书', '部署', '张三'].includes(w)));

 // Seed episodes: one matching 3+ char FTS term, plus episodes matching 2-char Chinese terms.
 seedEpisode('ep-fts-hit', 'ApolloPipeline release', 'Check ApolloPipeline status', 'ApolloPipeline succeeded');
 seedEpisode('ep-fts-ghost', 'ApolloPipeline ghost', 'Check ApolloPipeline ghost', 'Ghost row without FTS');
 // Remove ghost row from episodes_fts only: proves 3+ char search uses episodes_fts, not full-table scan.
 db.prepare("DELETE FROM episodes_fts WHERE task_id='ep-fts-ghost'").run();

 seedEpisode('ep-budget', '季度预算评审', '核对今年预算分配', '预算已确认 120 万');
 seedEpisode('ep-feishu', '飞书通知改造', '飞书群机器人推送异常', '飞书推送已恢复');
 seedEpisode('ep-deploy', '生产部署清单', '安排今晚部署窗口', '部署顺利完成');

 const callerTask = {
  id: 'caller-turn',
  space_id: space,
  mode: 'qa',
  title: '查询',
  prompt: '查询',
  origin: JSON.stringify(baseOrigin),
 };

 const ftsRes = recall({task: callerTask}, {query: 'ApolloPipeline'});
 assert.deepEqual(ftsRes.items.map(i => i.id), ['ep-fts-h']);

 for (const [word, expectedPrefix] of [['预算', 'ep-budge'], ['飞书', 'ep-feish'], ['部署', 'ep-deplo'], ['张三', 'ep-']]) {
  const res = recall({task: callerTask}, {query: word});
  assert.ok(res.count >= 1, `recall should match 2-char word "${word}"`);
  assert.ok(res.items.some(i => i.id.startsWith(expectedPrefix)), `recall("${word}") items=${JSON.stringify(res.items)}`);
 }

 // Default automatic attachment and explicit recall both surface matching 2-char Chinese episodes.
 const block = memoryFor({...callerTask, title: '预算', prompt: noisyMsg}, false);
 assert.match(block, /ep-budge/);
 assert.ok(recall({task:callerTask},{query:noisyMsg}).items.some(item=>item.id==='ep-budge'));

 // KB search: even when 12+ docs match a long term, 2-char Chinese words still hit via kb_bi and rank accurately.
 for (let i = 0; i < 14; i++) {
  kbWrite({scope: space, path: `noise/k8s-${i}.md`, title: `Kubernetes Note ${i}`, body: `kubernetes cluster doc ${i}`});
 }
 kbWrite({scope: space, path: 'finance/budget.md', title: '年度预算方案', summary: 'Q2 预算口径', body: '详细预算拆分表。'});
 kbWrite({scope: space, path: 'ops/feishu-deploy.md', title: '飞书部署手册', summary: '飞书与部署步骤', body: '使用 kubernetes 进行飞书部署。'});
 kbWrite({scope: space, path: 'ops/misc.md', title: '常规记录', body: '文中顺带提了一次预算。'});

 const budgetHits = kbSearch(space, '预算', 6);
 assert.equal(budgetHits[0].path, `/library/${space}/finance/budget.md`);
 assert.ok(budgetHits.some(p => p.path === `/library/${space}/ops/misc.md`));
 assert.match(budgetHits[0].snippet || '', /预算/);

 const mixedHits = kbSearch(space, 'kubernetes 飞书 部署', 5);
 assert.equal(mixedHits[0].path, `/library/${space}/ops/feishu-deploy.md`);

 const mixedBudget = kbSearch(space, 'kubernetes 预算', 5);
 assert.ok(mixedBudget.some(p => p.path === `/library/${space}/finance/budget.md`), '2-char term must not be starved by long-term FTS hits');
});

test('2. RBAC answeredByOwner isolation works across English and Chinese locales without Chinese prompt LIKE', () => {
 const guardSrc = readFileSync(resolve(repoRoot, 'core/auth/guard.ts'), 'utf8');
 const webTaskSrc = readFileSync(resolve(repoRoot, 'core/auth/web-task.ts'), 'utf8');
 assert.doesNotMatch(guardSrc, /本人回复了你此前提出的问题/);
 assert.doesNotMatch(webTaskSrc, /本人回复了你此前提出的问题/);

 const enAnsweredId = 'ans-en-no-id';
 const zhAnsweredId = 'ans-zh-with-id';
 const normalGroupId = 'normal-group-task';
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,'work',?,?,?,?)")
  .run(enAnsweredId, space, 'Owner reply', 'The owner replied privately: secret plan', 'complete',
   JSON.stringify({platform: 'feishu', chatId: 'grp-1', answeredByOwner: true}), 'done', now(), now());
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,'work',?,?,?,?)")
  .run(zhAnsweredId, space, '本人回复', '本人已答复，请继续原任务', 'complete',
   JSON.stringify({platform: 'feishu', chatId: 'grp-1', answeredByOwner: true, ownerAnswerId: 'dm-1'}), 'done', now(), now());
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,'work',?,?,?,?)")
  .run(normalGroupId, space, 'Group update', 'Normal group discussion', 'complete',
   JSON.stringify({platform: 'feishu', chatId: 'grp-1'}), 'ok', now(), now());

 for (const role of ['admin', 'member']) {
  const actor = {userId: 'u-non-owner', displayName: 'User', role, spaces: [space], isOwner: false};
  const vis = taskVisibility(actor);
  const canSee = id => !!db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${vis.sql}`).get(id, ...vis.params);
  assert.equal(canSee(enAnsweredId), false, `${role} must not see English answeredByOwner task`);
  assert.equal(canSee(zhAnsweredId), false, `${role} must not see ownerAnswerId task`);
  assert.equal(canSee(normalGroupId), true, `${role} should still see normal group task`);
 }

 const ownerActor = {userId: 'owner', displayName: 'Owner', role: 'owner', spaces: [space], isOwner: true};
 const ownerVis = taskVisibility(ownerActor);
 assert.ok(db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${ownerVis.sql}`).get(enAnsweredId, ...ownerVis.params));

 const groupTask = {id: 'other-group', space_id: space, origin: JSON.stringify({platform: 'feishu', chatId: 'grp-1'})};
 assert.equal(webTaskVisible(groupTask, enAnsweredId), false);
 assert.equal(webTaskVisible(groupTask, zhAnsweredId), false);
 assert.equal(webTaskVisible(groupTask, normalGroupId), true);

 const epFilter = webHistoryFilter(groupTask, 'task_id');
 assert.equal(db.prepare(`SELECT 1 FROM (SELECT ? AS task_id) WHERE ${epFilter.sql}`).get(enAnsweredId, ...epFilter.params), undefined);
 assert.equal(db.prepare(`SELECT 1 FROM (SELECT ? AS task_id) WHERE ${epFilter.sql}`).get(zhAnsweredId, ...epFilter.params), undefined);
 assert.ok(db.prepare(`SELECT 1 FROM (SELECT ? AS task_id) WHERE ${epFilter.sql}`).get(normalGroupId, ...epFilter.params));
});

test('3. installed prompts match placeReply default group behavior, owner guide roles match schema, and receipt reminder waits 2 minutes', async () => {
 addChannel({id: 'threaded-test', label: 'Threaded', appName: 'Threaded', threads: true});
 const grpOrigin = {platform: 'threaded-test', chatId: 'c1', messageId: 'm1', isPrivate: false};
 assert.equal(placeReply(grpOrigin, 'default reply').origin.inThread, false);
 assert.equal(placeReply(grpOrigin, '[话题] thread reply').origin.inThread, true);
 assert.equal(placeReply({...grpOrigin, threadId: 'th1'}, '[群内] back to group').origin.threadId, null);

 const [{systemFor:sysZh},{systemFor:sysEn}] = await Promise.all([
  import('../prompts/system.zh.mjs'), import('../prompts/system.en.mjs'),
 ]);
 const task = {space:'team',chat:{kind:'group',platform:'feishu'}};
 const zhText = sysZh(task), enText = sysEn(task);
 assert.match(zhText, /直接发在群里/);
 assert.match(enText, /go to the group.*by default|quote the question in the group/i);
 for (const text of [zhText,enText]) {
  assert.match(text, /\[话题\]/);
  assert.match(text, /\[群内\]/);
 }

 const ownerGuide = resolve(repoRoot, 'prompts/guides/owner.md');
 if (existsSync(ownerGuide)) {
  const guide = readFileSync(ownerGuide, 'utf8');
  const roleLine = guide.split('\n').find(l => l.includes('route={name, roles:'));
  if (roleLine) {
   for (const legal of ['work', 'listen', 'light', 'cli']) assert.ok(roleLine.includes(legal), `missing role ${legal}`);
   assert.doesNotMatch(roleLine, /\b(?:qa|quiet)\b/);
  }
 }

 // Receipt reminder: silent at 1 min, reminds at 2+ min for both private and group chats.
 for (const isPrivate of [false, true]) {
  const origin = JSON.stringify({platform: 'chat', appId: 'app-1', chatId: isPrivate ? 'dm-1' : 'g-1', isPrivate});
  const early = {id: randomUUID(), mode: 'work', status: 'running', origin, updated: new Date(Date.now() - 60e3).toISOString()};
  const due = {id: randomUUID(), mode: 'work', status: 'running', origin, updated: new Date(Date.now() - 125e3).toISOString()};
  assert.equal(receiptReminder(early), null, `must not nag at 60s (isPrivate=${isPrivate})`);
  assert.ok(receiptReminder(due), `should remind after 2m (isPrivate=${isPrivate})`);
 }
});

test('4. package.json typecheck and CI workflows enforce full types, syntax, and offline core test groups', () => {
 const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
 assert.match(pkg.scripts.typecheck, /tsconfig\.json/);
 assert.match(pkg.scripts.typecheck, /web\/tsconfig\.json/);

 const yml = readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8');
 for (const group of ['types', 'boundaries', 'syntax', 'egress', 'permissions', 'runtime', 'sdk']) {
  assert.match(yml, new RegExp(`scripts/check[^\\n]*\\b${group}\\b`), `missing check group ${group}`);
 }
});
