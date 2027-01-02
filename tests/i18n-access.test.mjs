import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';

const dir = mkdtempSync(join(tmpdir(),'herald-access-language-'));
process.env.HERALD_DATA = join(dir,'data');
process.env.HERALD_KEY = join(dir,'test.key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN',agent:{name:'Agent'},owner:{name:'Owner'}});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db, setSetting} = await import('../core/store.ts');
const {withLocale} = await import('../core/i18n/context.ts');
const {accessError} = await import('../core/i18n/access-errors.ts');
const {localizeError} = await import('../core/i18n/errors.ts');
const {CAPABILITIES,can} = await import('../core/access/policy.ts');
const {hookBlock} = await import('../core/access/hook.ts');
const {guestBlock} = await import('../core/access/guest.ts');
const {grantAction,grantWrite} = await import('../core/access/grants.ts');
const {sensitiveWrite,normalizeApiPath} = await import('../core/tools/github.ts');
const {normalizeGitlabPath} = await import('../core/tools/gitlab.ts');
after(() => {
 db.close();
 rmSync(dir,{recursive:true,force:true});
});

function check(message, code) {
 const en = accessError(message, 'en');
 assert.equal(en?.code,code);
 assert.deepEqual(withLocale('en',()=>localizeError(message,403)),en);
 assert.deepEqual(accessError(message,'zh-CN'),{...en,error:message});
 return en;
}

test('access policies and visitor fences preserve decisions in both locales', () => {
 const task = {space_id:'private',mode:'qa',origin:'{}'};
 const hook = {...task, origin: JSON.stringify({platform:'hook'})};
 for (const locale of ['en','zh-CN']) withLocale(locale, () => {
  assert.equal(can(task,'message.send'),null);
  assert.equal(hookBlock(hook,'/result',{}),null);
  assert.equal(/\p{Script=Han}/u.test(CAPABILITIES['message.send'].who),locale==='zh-CN');
  assert.match(check(can(task,'tool.write'),'ACCESS_TOOL_WRITE').error,/request_work/);
  assert.match(check(hookBlock(hook,'/send',{}),'ACCESS_WEBHOOK_DENIED').error,/request_work/);
  check(guestBlock({...task,space_id:'guest'},'/tool',{}),'ACCESS_GUEST_IDENTITY');
 });
 assert.equal(accessError('A user quoted 访客任务缺少身份','en'),undefined);
});

test('grant limits and invalid scopes identify the offending value without altering the grant', () => {
 const owner = {id:'task',mode:'work',space_id:'private',origin:JSON.stringify({isOwner:true})};
 const args = {op:'add',what:['write:gitlab'],who:['owner'],name:'Build',amountPerDay:2};
 assert.throws(() => grantAction(owner,{...args,what:['github:delete']}),e => {
  assert.deepEqual(check(e.message,'GRANT_SCOPE_FORBIDDEN').params,{scope:'github:delete'});
  return e.statusCode === 403;
 });
 grantAction(owner,args);
 assert.throws(() => grantWrite(owner,'gitlab','example',3),e => {
  assert.deepEqual(check(e.message,'GRANT_WRITE_LIMIT').params,{grant:'Build',limit:'2',used:'0',amount:'3'});
  return e.statusCode === 403;
 });
 setSetting('standingGrants',[{...args,who:['legacy-name'],where:[]}]);
 const note = withLocale('en',()=>grantAction(owner,{op:'list'}).grants[0].notice);
 assert.match(note,/platform, appId and senderId/);
});

test('Git tools retain request identifiers and user text in localized summaries and diagnostics', () => {
 const summary = locale => withLocale(locale,()=>sensitiveWrite('put','/repos/org/project/contents/file.txt',
  {branch:'main',message:'修复 {message}'}));
 const en = summary('en');
 const zh = summary('zh-CN');
 assert.equal(en.op,'default-commit');
 assert.equal(zh.op,en.op);
 assert.match(en.text,/Commit file.txt directly to branch main in org\/project/);
 assert.match(zh.text,/直接提交到 org\/project 的 main 分支/);
 for (const item of [en,zh]) assert.ok(item.text.includes('修复 {message}'));
 const merge = withLocale('en',()=>sensitiveWrite('put','/repos/org/project/pulls/12/merge',{merge_method:'squash'}));
 assert.deepEqual(merge,{op:'merge',text:'Merge PR #12 in org/project using squash'});
 for (const [normalize,code] of [[normalizeApiPath,'GITHUB_PATH_INVALID'],[normalizeGitlabPath,'GITLAB_PATH_INVALID']]) {
  assert.throws(()=>normalize('invalid path'),e=>check(e.message,code).code===code);
 }
 const result = check('GitHub 返回 422：provider details','GITHUB_UPSTREAM');
 assert.deepEqual(result.params,{status:'422'});
 assert.match(result.error,/provider details/);
 check('GitLab SSH 密钥未配置','GIT_SSH_MISSING');
 check('GitHub 写操作（Owner的账号）只接受Owner本人或亲自批准的请求','GITHUB_OWNER_REQUIRED');
});
