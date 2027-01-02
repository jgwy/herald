import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, afterEach, test} from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'herald-routing-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({extensions: [], cacheTtlMs: 20 * 60e3});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, getSetting, setSetting} = await import('../core/store.ts');
const {initDistribution} = await import('../core/bootstrap.ts');
initDistribution();
const {extensions} = await import('../core/extension-loader.ts');
const {registerTaskRole, taskRoleMeta, taskRoles, harnesses} = await import('../core/harness.ts');
const {taskAuthority} = await import('../core/access/authority.ts');
const {buildPrompt, taskRole, modelChoice, warmSessions} = await import('../core/conversation/conversation.ts');
const {effectiveCacheTtlMs} = await import('../core/conversation/cache-ttl.ts');
const {sessionBase, sessionKeyFor} = await import('../core/conversation/chats.ts');
const {freshenColdSession} = await import('../core/tasks/session-home.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const minute = 60e3;
const ago = n => new Date(Date.now() - n * minute).toISOString();
const chat = {platform: 'chat', appId: 'demo', chatId: 'c', senderId: 'm'};
const runner = {id: 'demo', model: () => 'current', ready: () => ({ok: true}), executionProfiles: ['openai']};
harnesses.set(runner.id, runner);

afterEach(() => {
 extensions.length = 0;
 setSetting('sessionRuns', {});
 setSetting('executionConfig', {});
});
after(async () => {
 await quiescent(() => new Promise(resolve => setImmediate(resolve)));
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('both role registration signatures route every task kind without mutating grants', () => {
 registerTaskRole({id: 'review', label: 'Review', defaultEffort: 'high'});
 registerTaskRole('review-fast', {defaultEffort: 'low'});
 assert.deepEqual(taskRoleMeta('review'), {label: 'Review', defaultEffort: 'high'});
 assert.deepEqual(taskRoles().filter(r => r.builtin).map(r => r.id), ['work', 'listen', 'light', 'cli']);
 assert.throws(() => registerTaskRole({id: '__proto__'}));
 assert.throws(() => registerTaskRole({id: 'bad', defaultEffort: 'unknown'}));
 const routes = [];
 extensions.push({routeTask(task, origin, ctx) {
  routes.push(ctx.builtinRole);
  origin.ownerApproved = true;
  task.mode = 'work';
  task.approved = true;
  return {role: 'review'};
 }});
 for (const [mode, origin] of [
  ['work', {}], ['qa', {implicit: true}], ['distill', {}], ['work', {background: true}],
  ['work', {cli: true, cliUser: 'friend'}], ['qa', {implicit: true, escalated: true}],
 ]) {
  const task = {mode, origin, approved: false};
  assert.equal(taskRole(task, origin, 's'), 'review');
  assert.equal(taskAuthority(task), 'read');
  assert.equal(origin.ownerApproved, undefined);
  assert.equal(task.mode, mode);
 }
 assert.deepEqual(routes, ['work', 'listen', 'light', 'light', 'cli', 'work']);
 extensions[0].routeTask = () => ({role: 'missing'});
 assert.equal(taskRole({mode: 'qa'}, {implicit: true}, 's'), 'listen');
});

test('cache estimates override the execution profile and deployment, with zero disabling reuse', () => {
 setSetting('executionConfig', {
  providers: [{id: 'pool', endpoint: 'https://example.org', protocol: 'openai'}],
  profiles: [{id: 'slow', provider: 'pool', harness: 'demo', model: 'old', cacheTtlMs: 120 * minute}],
 });
 assert.equal(effectiveCacheTtlMs(), 20 * minute);
 assert.equal(effectiveCacheTtlMs({profileId: 'slow'}), 120 * minute);
 extensions.push({cacheTtlMs: () => NaN}, {cacheTtlMs: ctx => ctx.model === 'old' ? 0 : null});
 assert.equal(effectiveCacheTtlMs({profileId: 'slow', model: 'old'}), 0);
 assert.equal(effectiveCacheTtlMs({profileId: 'slow'}), 120 * minute);
});

test('a router can promote a warm turn and return to a cheaper role once the cache cools', () => {
 const task = {space_id: 'private', mode: 'work'};
 const run = {model: 'old', harness: 'demo', role: 'review', at: ago(10)};
 setSetting('sessionRuns', {s: run});
 extensions.push({
  routeTask(_task, _origin, ctx) {
   return {role: ctx.cacheWarm ? ctx.previous.role : 'review-fast'};
  },
 });
 assert.deepEqual(modelChoice('demo', task, {}, 's', null), {role: 'review', effort: 'high', model: 'current'});
 extensions.push({cacheTtlMs: ctx => ctx.harness === 'demo' ? 5 * minute : null});
 assert.deepEqual(modelChoice('demo', task, {}, 's', null), {role: 'review-fast', effort: 'low', model: 'current'});
 assert.equal(modelChoice('demo', task, {}, 's', null, 'review').model, 'current');
});

test('an expired cache alone cannot rotate or inject a second conversation', () => {
 const session=sessionBase('private',chat);
 const ts=ago(50);
 const usage=JSON.stringify({contextTokens:90000});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,usage,executor)
  VALUES('prev','private','previous','detail','complete','work',?,?,?,?,?,'demo')`).run(JSON.stringify(chat),ts,ts,session,usage);
 const task={id:'next',space_id:'private',session_key:'other',mode:'work',origin:JSON.stringify(chat),attempts:0,prompt:'follow up'};
 assert.deepEqual(warmSessions(task,chat),[]);
 assert.doesNotMatch(buildPrompt(task,''),/Other warm sessions in this chat|还热着的其他会话/);
 assert.equal(sessionKeyFor('private',chat,'fallback'),session);
 const existing={...task,session_key:session};
 freshenColdSession(existing);
 assert.equal(existing.session_key,session);
});

test('unsupported context controls stay hidden and old settings survive a downgrade',async()=>{
 const {settingsAction}=await import('../core/broker/desk-settings.ts');
 const {visibleCollabSettings,saveCollabSettings}=await import('../core/conversation/chat-state.ts');
 setSetting('collab',{compactMinutes:7});
 try{
  assert.equal(visibleCollabSettings().compactMinutes,undefined);
  assert.throws(()=>settingsAction({},{key:'collab.episodeMinutes'}),{statusCode:404});
  assert.throws(()=>saveCollabSettings({compactMinTokens:30000}),{statusCode:400});
  saveCollabSettings({compactMinutes:30,rotateTokens:120000});
  assert.equal(getSetting('collab').compactMinutes,7);
  assert.equal(visibleCollabSettings().rotateTokens,120000);
 }finally{setSetting('collab',{});}
});

test('a pinned CLI test never substitutes another harness before or after launch', async t=>{
 const {pickHarness,handleFailure}=await import('../core/harness.ts');
 let available=false;
 const target={id:'target',ready:()=>({ok:available}),refused:()=>true};
 harnesses.set(target.id,target);
 t.after(()=>harnesses.delete(target.id));
 const origin={cli:true,test:true,executor:'target'};
 const task={id:'probe',executor:'target',space_id:'private',mode:'work',origin:JSON.stringify(origin)};
 const blocked=pickHarness(task,'work');
 assert.equal(blocked.id,'target');
 assert.ok(blocked.problem && !blocked.retryAt);
 assert.equal(pickHarness({...task,origin:JSON.stringify({...origin,test:false})},'work').id,'demo');
 available=true;
 assert.deepEqual(pickHarness(task,'work'),{id:'target'});
 assert.equal(handleFailure(task,'refused',''),null);
});

test('fresh handoffs only use the same space and exact session family', async () => {
 const {handoff}=await import('../core/conversation/conversation.ts');
 const {continuity}=await import('../core/tasks/continuity.ts');
 db.exec("INSERT INTO spaces(id,name,kind,created) VALUES('other','Other','company','2025-01-01')");
 const insert=db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,result,status,mode,origin,created,updated,session_key)
  VALUES(?,?,?,'sensitive-body',?,'complete','work','{}',?,?,?)`);
 for(const [i,[space,key]] of [['private','a_b-g1~p123abc'],['private','a_b-extra'],['private','axb'],['other','a_b']].entries())
  insert.run('answer-'+i,space,'title-'+i,'result-'+i,ago(5-i),ago(5-i),key);
 const next={id:'next-hand',space_id:'private',session_key:'a_b-g2',origin:'{}'};
 const msg=handoff(next);
 assert.match(msg,/result-0/);
 assert.doesNotMatch(msg,/sensitive-body|result-[123]/);
 assert.deepEqual(continuity(next,next.session_key).conversation.map(x=>x.title),['title-0']);
});

test('a receipt sent before a restricted result cannot authorize a handoff', async () => {
 const {handoff}=await import('../core/conversation/conversation.ts');
 const {continuity}=await import('../core/tasks/continuity.ts');
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,result,status,mode,origin,created,updated,session_key,taint)
  VALUES('sensitive','private','unpublished','private text','hidden result','complete','work',?,?,?,'limited-session','["private"]')`)
  .run(JSON.stringify({...chat,configSpace:'other'}),ago(5),ago(5));
 const next={id:'current',space_id:'private',session_key:'limited-session',origin:JSON.stringify({...chat,configSpace:'other'})};
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES('receipt','sensitive',?,'Working',?,'message','sent')")
  .run(next.origin,ago(5));
 assert.equal(handoff(next),'');
 assert.deepEqual(continuity(next,next.session_key).conversation,[]);
});
