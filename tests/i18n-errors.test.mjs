import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-localized-api-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN', extensions: []});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, now} = await import('../core/store.ts');
const {withLocale} = await import('../core/i18n/server.ts');
const {localizeError, localizeValidationError, systemMessage} = await import('../core/i18n/errors.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
const {languageHooks} = await import('../core/api/languages.ts');
const {buildMergedPrompt, shouldMergeWithRunningWebTask} = await import('../core/api/chat-coalesce.ts');
const {mcpRoutes} = await import('../core/api/mcp.ts');
const {harnessesView} = await import('../core/api/harnesses.ts');
after(() => {
 db.close();
 rmSync(root, {recursive: true, force: true});
});

test('API errors retain stable codes and template arguments across concurrent locales', async () => {
 const convert = (locale, message) => withLocale(locale, async () => {
  await Promise.resolve();
  return localizeError(message, 403);
 });
 const source = '档案 studio 需要支持 gemini 协议的执行器';
 const [en, zh] = await Promise.all([convert('en', source), convert('zh-CN', source)]);
 assert.deepEqual(en, {code:'EXECUTION_UNSUPPORTED_PROTOCOL', error:'Profile studio requires a harness that supports gemini.',
  params: {profileId:'studio', protocol:'gemini'}});
 assert.deepEqual(zh, {...en, error: source});
 assert.equal(localizeError('请先登录',401).error, '请先登录');
 withLocale('en', () => {
  for (const [message, code] of [
   ['请先登录','AUTH_REQUIRED'], ['当前空间仅授予只读权限','SPACE_READ_ONLY'],
   ['邀请码无效、已过期或与登录身份不匹配','INVITATION_INVALID'], ['任务不存在','TASK_NOT_FOUND'],
   ['群聊工作空间已变更，请重新提交任务','TEAM_GROUP_CHANGED'], ['该空间未开放共享对话','CHAT_SHARING_UNAVAILABLE'],
   ['未找到可编辑的 MCP 服务：sample','MCP_EDIT_MISSING'], ['缺少 接口地址（OpenAI 兼容）','HARNESS_FIELD_REQUIRED'],
   ['字段太多（上限 20）','SECRET_FIELD_LIMIT'], ['操作未完成，请查看运行事件（请求 abc12345）','INTERNAL_ERROR'],
  ]) {
   const result = localizeError(message,403);
   assert.equal(result.code, code);
   assert.doesNotMatch(result.error, /\p{Script=Han}/u);
  }
  const withName = localizeError('空间不存在：用户空间',404);
  assert.equal(withName.params.spaceId, '用户空间');
  assert.match(withName.error, /用户空间/);
  assert.equal(localizeError('Unreachable host',502).error, 'Unreachable host');
  assert.equal(localizeError('未登记的内部错误',502).error, 'The upstream service returned an error.');
  assert.equal(systemMessage('自定义信息，请先登录'), '自定义信息，请先登录');
 });
});

test('validation errors keep field paths and field-specific reasons', () => {
 const issues = [{path:['profiles',0,'id'], message:'执行档案 ID 重复'}, {path:['enabled'], message:'Expected boolean'}];
 const zh = localizeValidationError(issues);
 const en = withLocale('en', () => localizeValidationError(issues));
 assert.equal(zh.error, 'profiles.0.id: 执行档案 ID 重复；enabled: Expected boolean');
 assert.equal(en.code, 'VALIDATION_ERROR');
 assert.deepEqual(en.params.fields, ['profiles.0.id', 'enabled']);
 assert.match(en.error, /Duplicate execution profile ID/);
 assert.doesNotMatch(en.error, /\p{Script=Han}/u);
});

test('dashboard details translate only system fields and usage cache entries are locale-specific', async t => {
 const app = fastify();
 t.after(() => app.close());
 languageHooks(app);
 app.addHook('onRequest', async req => {
  req.actor = {userId:'owner', role:'owner', isOwner:true, spaces:['private','shared']};
 });
 tasksRoutes(app);
 mcpRoutes(app);
 const title = '请先登录';
 const stamp = now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,error,usage)
  VALUES('localized','private',?,?,'blocked','work',?,?,?,?,?)`).run(title,title,JSON.stringify({platform:'dashboard'}),
   stamp,stamp,'等待发起人完成外部授权', JSON.stringify({total:{input_tokens:100,output_tokens:20}}));
 const run = async (locale, url, payload) => (await app.inject({url:'/api/'+url, headers:{'accept-language':locale},
  method: payload ? 'POST' : 'GET',payload})).json();
 assert.deepEqual(await run('en','tasks/missing'), {code:'TASK_NOT_FOUND',error:'Task not found.'});
 assert.deepEqual(await run('zh-CN','tasks/missing'), {code:'TASK_NOT_FOUND',error:'任务不存在'});
 const zh = await run('zh-CN','usage/scenes');
 const en = await run('en','usage/scenes');
 assert.equal(zh.labels.dashboard, '看板');
 assert.equal(en.labels.dashboard, 'Dashboard');
 assert.equal(en.top[0].chat,'Dashboard');
 assert.equal(en.top[0].title,title);
 const task = await run('en','tasks/localized');
 assert.equal(task.prompt,title);
 assert.equal(task.title,title);
 assert.match(task.error,/Waiting for/);
 assert.equal((await run('zh-CN','tasks/localized')).error,'等待发起人完成外部授权');
 const probe = await run('en','mcp/test',{command:'offline'});
 assert.equal(probe.stage,'unverified');
 assert.match(probe.note,/task container/);
 const imported = await run('en','mcp/import',{servers:{offline: {}}});
 assert.equal(imported.skipped[0].code,'MCP_ADDRESS_REQUIRED');
 assert.doesNotMatch(imported.skipped[0].reason,/\p{Script=Han}/u);
 const roles = withLocale('en', () => harnessesView().roles);
 assert.equal(roles.find(r => r.id === 'work').label, 'Work');
});

test('chat merges preserve message text and localize only the generated prompts', () => {
 assert.equal(shouldMergeWithRunningWebTask('New topic: release notes', false), false);
 assert.equal(shouldMergeWithRunningWebTask('Ignore my last message', false), false);
 assert.equal(shouldMergeWithRunningWebTask('Please include a new topic in the notes', false), true);
 const parts = [{text:'请先登录', images:[]}, {text:'', images:[{}]}];
 const body = withLocale('en', () => buildMergedPrompt(parts, {amended:true}));
 assert.match(body, /^请先登录/);
 assert.match(body, /Please look at my images/);
 assert.match(body, /latest update/);
});
