import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after} from 'node:test';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'herald-policy-engine-'));
writeFileSync(join(dir, 'master.key'), randomBytes(32), {mode: 0o600});
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'master.key');
process.env.HERALD_PROFILE = JSON.stringify({
 mode: 'personal',
 extensions: [],
 agent: {name: 'Agent'},
 owner: {name: 'Owner'},
});
process.env.NODE_ENV = 'test';

const {db, hash, now, saveCredential, setSetting} = await import('../core/store.ts');
const {
 authorizeTask,
 credentialRevision,
 envelopeOf,
 reverifyTask,
 reverifyTaskSafe,
} = await import('../core/access/policy-engine.ts');
const {worker} = await import('../core/broker/context.ts');
const {installBrokerHooks} = await import('../core/broker/runtime.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {hookOrigin} = await import('../core/access/who.ts');
const {unavailable} = await import('../core/access/connections.ts');

after(() => {
 try { db.close(); } catch {}
 rmSync(dir, {recursive: true, force: true});
});

db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('alpha','Alpha','company',?)").run(now());
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('beta','Beta','company',?)").run(now());
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('private','Private','personal',?)").run(now());

function seedTask({
 id = 't-' + randomBytes(4).toString('hex'),
 space_id = 'alpha',
 status = 'running',
 mode = 'work',
 approved = now(),
 attempts = 1,
 origin = {platform: 'feishu', configSpace: space_id, appId: 'app-a', chatId: 'oc_grp1', isPrivate: false, isOwner: true, senderId: 'ou_owner'},
 session_key = 'sk-' + id,
} = {}) {
 const ts = now();
 const rawToken = 'tok-' + randomBytes(12).toString('hex');
 const tokenHash = hash(rawToken);
 db.prepare(`INSERT OR REPLACE INTO tasks(id,space_id,title,prompt,status,mode,approved,attempts,origin,session_key,created,updated)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  id, space_id, 'title-' + id, 'prompt', status, mode, approved, attempts,
  typeof origin === 'string' ? origin : JSON.stringify(origin), session_key, ts, ts,
 );
 db.prepare('INSERT OR REPLACE INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)')
  .run(tokenHash, id, space_id, Date.now() + 3600_000);
 return {
  id,
  rawToken,
  tokenHash,
  task: db.prepare('SELECT * FROM tasks WHERE id=?').get(id),
 };
}

test('envelopeOf normalizes principal, authority, flags and malformed origins with backward compatibility', () => {
 const ownerDash = envelopeOf({
  id: 't1', space_id: 'private', mode: 'work', status: 'running', approved: now(), attempts: 2,
  origin: JSON.stringify({platform: 'dashboard', userId: 'owner'}),
 });
 assert.equal(ownerDash.authority, 'owner');
 assert.equal(ownerDash.principal.kind, 'owner');
 assert.equal(ownerDash.principal.isOwner, true);
 assert.equal(ownerDash.principal.isPrivateSeat, true);
 assert.equal(ownerDash.flags.approved, true);
 assert.equal(ownerDash.attempts, 2);

 const memberDelegated = envelopeOf({
  id: 't2', space_id: 'alpha', mode: 'work', status: 'running', approved: now(), attempts: 1,
  origin: JSON.stringify({platform: 'feishu', configSpace: 'alpha', appId: 'app-a', chatId: 'oc_1', senderId: 'ou_bob', delegated: true}),
 });
 assert.equal(memberDelegated.authority, 'delegated');
 assert.equal(memberDelegated.principal.kind, 'member');
 assert.equal(memberDelegated.principal.isOwner, false);
 assert.equal(memberDelegated.principal.isPrivateSeat, false);
 assert.equal(memberDelegated.flags.delegated, true);
 assert.equal(memberDelegated.configSpace, 'alpha');

 const hookTask = envelopeOf({
  id: 't3', space_id: 'alpha', mode: 'work', status: 'running', approved: now(), attempts: 1,
  origin: JSON.stringify({...hookOrigin('desk', {id: 'peer'}, 'ev-1', 'west'), connectionGrantId: 'bind-1'}),
 });
 assert.equal(hookTask.principal.kind, 'hook');
 assert.equal(hookTask.flags.fromHook, true);
 assert.equal(hookTask.flags.hasConnectionGrant, true);
 assert.equal(hookTask.connectionGrantId, 'bind-1');

 const overheard = envelopeOf({
  id: 't4', space_id: 'alpha', mode: 'work', status: 'running', approved: now(), attempts: 1,
  origin: JSON.stringify({platform: 'feishu', isOwner: true, escalated: true}),
 });
 assert.equal(overheard.source, 'overheard');
 assert.equal(overheard.authority, 'read');
 assert.equal(overheard.flags.overheard, true);

 // Backward compatibility with malformed / empty origin JSON
 const legacy = envelopeOf({id: 't5', space_id: 'alpha', mode: 'qa', status: 'running', origin: '{broken'});
 assert.equal(legacy.spaceId, 'alpha');
 assert.equal(legacy.authority, 'read');
 assert.deepEqual(legacy.origin, {});
});

test('authorizeTask wraps can(), normalizes overheard tasks, handles approval gates and fails closed on unknown capabilities', () => {
 const ownerWork = {
  id: 'a1', space_id: 'private', mode: 'work', approved: now(),
  origin: JSON.stringify({platform: 'dashboard', userId: 'owner'}),
 };
 assert.deepEqual(authorizeTask(ownerWork, 'message.otherChat'), {effect: 'allow'});
 assert.deepEqual(authorizeTask(ownerWork, 'tool.write'), {effect: 'allow'});

 // Approval gate yields 'approve' when capability itself is allowed
 const gated = authorizeTask(ownerWork, 'tool.write', {
  approvalGate: env => env.authority === 'owner',
  approvalReason: 'Confirm production release',
 });
 assert.equal(gated.effect, 'approve');
 assert.equal(gated.code, 'APPROVAL_REQUIRED');
 assert.equal(gated.reason, 'Confirm production release');

 // QA task cannot write or send to other chats
 const qaTask = {
  id: 'a2', space_id: 'alpha', mode: 'qa', approved: null,
  origin: JSON.stringify({platform: 'feishu', configSpace: 'alpha', chatId: 'oc_1', senderId: 'ou_bob'}),
 };
 const deniedWrite = authorizeTask(qaTask, 'tool.write');
 assert.equal(deniedWrite.effect, 'deny');
 assert.equal(deniedWrite.code, 'POLICY_DENIED');
 assert.ok(deniedWrite.reason);

 // Overheard task with stale isOwner/approved flags is normalized to read-only before evaluation
 const staleOverheard = {
  id: 'a3', space_id: 'alpha', mode: 'work', approved: now(),
  origin: JSON.stringify({platform: 'feishu', isOwner: true, ownerApproved: true, implicit: true}),
 };
 assert.equal(authorizeTask(staleOverheard, 'tool.write').effect, 'deny');
 assert.equal(authorizeTask(staleOverheard, 'message.otherChat').effect, 'deny');

 // Unknown capability fails closed
 const unknown = authorizeTask(ownerWork, 'nonexistent.capability');
 assert.equal(unknown.effect, 'deny');
 assert.equal(unknown.code, 'UNKNOWN_CAPABILITY');
});

test('worker authorization is live across body parsing, callbacks and response serialization', async t => {
 const seeded=seedTask({space_id:'private',origin:{platform:'dashboard',userId:'owner'}});
 const app=Fastify();
 t.after(()=>app.close());
 const call=url=>app.inject({method:'POST',url,headers:{authorization:'Bearer '+seeded.rawToken},payload:{}});
 installBrokerHooks(app);
 app.addHook('preHandler',async req=>{
  if(req.url==='/revoke')db.prepare('DELETE FROM worker_tokens WHERE token=?').run(seeded.tokenHash);
  if(req.url==='/rotate')db.prepare('UPDATE tasks SET attempts=attempts+1 WHERE id=?').run(seeded.id);
 });
 app.post('/revoke',async req=>({id:worker(req).task_id}));
 app.post('/rotate',async req=>({id:worker(req).task_id}));
 app.post('/read',async req=>{
  const first=worker(req);
  db.prepare("UPDATE tasks SET title='changed' WHERE id=?").run(seeded.id);
  assert.notEqual(first.task.title,'changed');
  assert.equal(worker(req).task.title,'changed');
  assert.equal(worker(req,{fresh:true}).task.title,'changed');
  return {id:first.task_id,title:worker(req).task.title};
 });
 app.post('/cancel',async req=>{
  assert.equal(worker(req).task.status,'running');
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(seeded.id);
  await Promise.resolve();
  assert.equal(worker(req,true).task.status,'cancelled');
  return {id:worker(req).task_id};
 });
 assert.deepEqual((await call('/read')).json(),{id:seeded.id,title:'changed'});
 assert.equal((await call('/rotate')).statusCode,403);
 assert.equal((await call('/cancel')).statusCode,403);
 assert.equal((await call('/revoke')).statusCode,401);
});

test('broker withholds revoked tool results before sending any payload or consuming notices', async t=>{
 const app=Fastify();
 t.after(()=>app.close());
 installBrokerHooks(app);
 const secret='private response';
 const handler=async req=>{
  const w=worker(req);
  await Promise.resolve();
  const {change,shape}=req.body;
  if(change==='revoke')db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(w.task_id);
  if(change==='rotate')db.prepare('UPDATE tasks SET attempts=attempts+1 WHERE id=?').run(w.task_id);
  if(change==='stop')db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(w.task_id);
  return {object:{secret},array:[secret],text:secret,bytes:Buffer.from(secret)}[shape];
 };
 app.post('/tool',handler);
 app.post('/extension',handler);
 const call=(job,url,shape,change)=>app.inject({method:'POST',url,headers:{authorization:'Bearer '+job.rawToken},payload:{shape,change}});
 for(const [url,shape,change,status,code] of [
  ['/tool?args=1','object','revoke',401,'TOKEN_INVALID'],
  ['/tool','array','rotate',403,'ATTEMPT_MISMATCH'],
  ['/tool','text','revoke',401,'TOKEN_INVALID'],
  ['/tool','bytes','stop',403,'TASK_STOPPED'],
  ['/extension','object','revoke',401,'TOKEN_INVALID'],
 ]){
  const job=seedTask();
  db.prepare("INSERT INTO task_notices(task_id,from_task,text,created) VALUES(?,'other','[New rule] Follow up',?)").run(job.id,now());
  const response=await call(job,url,shape,change);
  assert.equal(response.statusCode,status,response.body);
  assert.equal(response.json().code,code);
  assert.ok(!response.body.includes(secret));
  assert.equal(db.prepare('SELECT delivered FROM task_notices WHERE task_id=?').get(job.id).delivered,null);
 }
 const valid=seedTask();
 db.prepare("INSERT INTO task_notices(task_id,from_task,text,created) VALUES(?,'other','[New rule] Follow up',?)").run(valid.id,now());
 assert.deepEqual((await call(valid,'/tool','object')).json(),{secret,notice:'[New rule] Follow up'});
 assert.deepEqual((await call(valid,'/tool','object')).json(),{secret});
});

test('broker acknowledges the final result, a failure and a stopped task checkpoint', async t=>{
 const app=Fastify();
 t.after(()=>app.close());
 installBrokerHooks(app);
 lifecycleRoutes(app);
 for(const [url,before,after] of [['/result','running','complete'],['/failure','running','blocked'],['/checkpoint','paused','paused']]){
  const job=seedTask({status:before,origin:{platform:'dashboard',userId:'owner'}});
  const response=await app.inject({method:'POST',url,headers:{authorization:'Bearer '+job.rawToken},payload:{text:'done'}});
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().ok,true);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(job.id).status,after);
 }
});

test('worker identity must match the current workspace and no caller can supply a stale approval snapshot',()=>{
 const seeded=seedTask();
 const input={token:seeded.tokenHash};
 const stale={tokenRow:{token:seeded.tokenHash,task_id:seeded.id,space_id:'alpha',expires:Date.now()+60000},taskRow:seeded.task};
 db.prepare("UPDATE tasks SET space_id='beta' WHERE id=?").run(seeded.id);
 assert.throws(()=>reverifyTask(input),{code:'SPACE_CHANGED'});
 db.prepare("UPDATE worker_tokens SET expires=0 WHERE token=?").run(seeded.tokenHash);
 assert.throws(()=>reverifyTask(input,{preloaded:stale}),{code:'TOKEN_INVALID'});
 assert.equal(authorizeTask({...seeded.task,origin:'{broken'},'tool.write').effect,'deny');
});

test('replacing a supervisor application does not transfer old global-group tasks',()=>{
 const appId='replacement';
 saveCredential('alpha','feishu',{appId,enabled:true,ownerId:'user'});
 setSetting('supervisor',{spaceId:'alpha',kind:'feishu',appId});
 const seed = appId=>seedTask({space_id:'private',origin:{platform:'feishu',configSpace:'alpha',isOwner:false,appId,chatId:'shared',globalGroup:true}});
 const old=seed('previous'),current=seed(appId);
 assert.throws(()=>reverifyTask({token:old.tokenHash}),{code:'GLOBAL_ACCESS_CHANGED'});
 assert.equal(reverifyTask({token:current.tokenHash}).task_id,current.id);
});

test('reverifyTask and reverifyTaskSafe block cancellation, attempt drift, space change, token revocation, credential rotation and supervisor loss', () => {
 saveCredential('alpha', 'feishu', {appId: 'cli_a1', appSecret: 'sec', enabled: true, ownerId: 'ou_owner', privateChatId: 'oc_dm_a1', revision: 1});
 const rev1 = credentialRevision('alpha', 'feishu');

 const seeded = seedTask({
  space_id: 'alpha',
  attempts: 2,
  origin: {platform: 'feishu', configSpace: 'alpha', appId: 'cli_a1', chatId: 'oc_grp1', isPrivate: false, isOwner: true, senderId: 'ou_owner'},
 });

 // Happy path
 const ok = reverifyTaskSafe({
  token: seeded.tokenHash,
  taskId: seeded.id,
  expectedSpaceId: 'alpha',
  expectedAttempts: 2,
  requireRunning: true,
  requireOwner: true,
  requireCredential: {space: 'alpha', kind: 'feishu', appId: 'cli_a1', revision: 1},
 });
 assert.equal(ok.ok, true);
 if (ok.ok) {
  assert.equal(ok.envelope.taskId, seeded.id);
  assert.equal(ok.worker.task_id, seeded.id);
 }

 // Opaque credentialRevision digest also matches
 const okDigest = reverifyTaskSafe({
  taskId: seeded.id,
  expectedSpaceId: 'alpha',
  requireCredential: {space: 'alpha', kind: 'feishu', appId: 'cli_a1', revision: rev1},
 });
 assert.equal(okDigest.ok, true);

 // 1. Attempt mismatch
 const badAttempt = reverifyTaskSafe({
  token: seeded.tokenHash,
  taskId: seeded.id,
  expectedAttempts: 1,
 }, {conflictStatus: 409});
 assert.equal(badAttempt.ok, false);
 if (!badAttempt.ok) {
  assert.equal(badAttempt.statusCode, 409);
  assert.equal(badAttempt.code, 'ATTEMPT_MISMATCH');
 }

 // 2. Space drift
 const badSpace = reverifyTaskSafe({
  taskId: seeded.id,
  expectedSpaceId: 'beta',
 });
 assert.equal(badSpace.ok, false);
 if (!badSpace.ok) assert.equal(badSpace.code, 'SPACE_CHANGED');

 // 3. Credential revision / appId / disabled rotation
 saveCredential('alpha', 'feishu', {appId: 'cli_a1', appSecret: 'sec2', enabled: true, ownerId: 'ou_owner', privateChatId: 'oc_dm_a1', revision: 2});
 const badNumRev = reverifyTaskSafe({
  taskId: seeded.id,
  requireCredential: {space: 'alpha', kind: 'feishu', appId: 'cli_a1', revision: 1},
 });
 assert.equal(badNumRev.ok, false);
 if (!badNumRev.ok) assert.equal(badNumRev.code, 'CREDENTIAL_CHANGED');

 const badDigestRev = reverifyTaskSafe({
  taskId: seeded.id,
  requireCredential: {space: 'alpha', kind: 'feishu', appId: 'cli_a1', revision: rev1},
 });
 assert.equal(badDigestRev.ok, false);
 if (!badDigestRev.ok) assert.equal(badDigestRev.code, 'CREDENTIAL_CHANGED');

 // 4. Private seat requirement blocks group chat owner task
 const needSeat = reverifyTaskSafe({taskId: seeded.id, requirePrivateSeat: true});
 assert.equal(needSeat.ok, false);
 if (!needSeat.ok) assert.equal(needSeat.code, 'PRIVATE_SEAT_REQUIRED');

 // 5. Cancelled task blocked
 db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(seeded.id);
 const cancelled = reverifyTaskSafe({token: seeded.tokenHash, taskId: seeded.id, requireRunning: true});
 assert.equal(cancelled.ok, false);
 if (!cancelled.ok) assert.equal(cancelled.code, 'TASK_STOPPED');

 // 6. Revoked token blocked with 401 TOKEN_INVALID
 db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(seeded.id);
 db.prepare('DELETE FROM worker_tokens WHERE token=?').run(seeded.tokenHash);
 assert.throws(
  () => reverifyTask({token: seeded.tokenHash, taskId: seeded.id}),
  err => err.statusCode === 401 && err.code === 'TOKEN_INVALID',
 );

 // 7. Private-space supervisor revocation returns GLOBAL_ACCESS_CHANGED
 setSetting('supervisor', {spaceId: 'alpha', kind: 'feishu', appId: 'cli_a1'});
 const privDm = seedTask({
  space_id: 'private',
  origin: {platform: 'feishu', configSpace: 'alpha', appId: 'cli_a1', chatId: 'oc_dm_a1', isPrivate: true, isOwner: true, senderId: 'ou_owner'},
 });
 assert.equal(reverifyTaskSafe({token: privDm.tokenHash, taskId: privDm.id}).ok, true);
 setSetting('supervisor', null);
 const supLost = reverifyTaskSafe({token: privDm.tokenHash, taskId: privDm.id});
 assert.equal(supLost.ok, false);
 if (!supLost.ok) {
  assert.equal(supLost.statusCode, 403);
  assert.equal(supLost.code, 'GLOBAL_ACCESS_CHANGED');
 }
});

test('reverifyTaskSafe blocks revoked team membership and malformed teamPolicy fail-closed', () => {
 const teamDir = mkdtempSync(join(tmpdir(), 'herald-pe-team-'));
 try {
  writeFileSync(join(teamDir, 'master.key'), randomBytes(32), {mode: 0o600});
  const script = `
   import assert from 'node:assert/strict';
   const {db, now, saveCredential} = await import('./core/store.ts');
   const {reverifyTaskSafe} = await import('./core/access/policy-engine.ts');

   db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('team1','Team 1','company',?)").run(now());
   saveCredential('team1', 'feishu', {appId: 'cli_t1', appSecret: 'sec', enabled: true, ownerId: 'ou_owner'});
   db.prepare("INSERT INTO users(id,username,display_name,role,status,created,updated) VALUES('u_m1','m1','Member 1','member','active',?,?)").run(now(), now());
   db.prepare("INSERT INTO space_members(space_id,user_id,role,created) VALUES('team1','u_m1','member',?)").run(now());
   db.prepare("INSERT INTO user_identities(provider,tenant,external_id,user_id,created) VALUES('channel:feishu','cli_t1','ou_m1','u_m1',?)").run(now());

   const origin = {platform: 'feishu', configSpace: 'team1', appId: 'cli_t1', chatId: 'oc_grp', isPrivate: false, isOwner: false, senderId: 'ou_m1', senderType: 'user', teamUserId: 'u_m1', teamAdmission: 'members'};
   const ts = now();
   db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,attempts,created,updated) VALUES('tm-task','team1','t','p','running','work',?,1,?,?)").run(JSON.stringify(origin), ts, ts);

   assert.equal(reverifyTaskSafe({taskId: 'tm-task', expectedSpaceId: 'team1', expectedAttempts: 1}).ok, true);

   // Member disabled -> fail-closed
   db.prepare("UPDATE users SET status='disabled' WHERE id='u_m1'").run();
   const disabledRes = reverifyTaskSafe({taskId: 'tm-task', expectedSpaceId: 'team1', expectedAttempts: 1});
   assert.equal(disabledRes.ok, false);
   assert.equal(disabledRes.statusCode, 403);

   // Space membership removed -> fail-closed
   db.prepare("UPDATE users SET status='active' WHERE id='u_m1'").run();
   db.prepare("DELETE FROM space_members WHERE user_id='u_m1'").run();
   const unshared = reverifyTaskSafe({taskId: 'tm-task', expectedSpaceId: 'team1', expectedAttempts: 1});
   assert.equal(unshared.ok, false);
   assert.equal(unshared.statusCode, 403);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
   cwd: process.cwd(),
   env: {
    ...process.env,
    HERALD_DATA: teamDir,
    HERALD_KEY: join(teamDir, 'master.key'),
    HERALD_MODE: 'team',
    HERALD_PROFILE: JSON.stringify({mode: 'team', extensions: [], agent: {name: 'Agent'}, owner: {name: 'Owner'}}),
    NODE_ENV: 'test',
   },
   stdio: 'pipe',
  });
 } finally {
  rmSync(teamDir, {recursive: true, force: true});
 }
});

test('broker error handler preserves all named business error codes (CONNECTION_UNAVAILABLE, GLOBAL_ACCESS_CHANGED, CREDENTIAL_CHANGED)', async () => {
 const app = Fastify();
 installBrokerHooks(app);

 app.get('/conn', async () => { unavailable(); });
 app.get('/cred', async () => {
  const seeded = seedTask({space_id: 'alpha'});
  reverifyTask({taskId: seeded.id, requireCredential: {space: 'alpha', kind: 'feishu', appId: 'wrong-app'}});
 });
 app.get('/global', async () => {
  setSetting('supervisor', null);
  const seeded = seedTask({
   space_id: 'private',
   origin: {platform: 'feishu', configSpace: 'alpha', appId: 'cli_a1', chatId: 'oc_dm_a1', isPrivate: true, isOwner: true, senderId: 'ou_owner'},
  });
  reverifyTask({token: seeded.tokenHash, taskId: seeded.id});
 });
 app.get('/numeric-code', async () => {
  throw Object.assign(new Error('exit failure'), {statusCode: 400, code: 1});
 });

 try {
  const rConn = await app.inject({method: 'GET', url: '/conn'});
  assert.equal(rConn.statusCode, 403);
  assert.equal(rConn.json().code, 'CONNECTION_UNAVAILABLE');

  const rCred = await app.inject({method: 'GET', url: '/cred'});
  assert.equal(rCred.statusCode, 403);
  assert.equal(rCred.json().code, 'CREDENTIAL_CHANGED');

  const rGlobal = await app.inject({method: 'GET', url: '/global'});
  assert.equal(rGlobal.statusCode, 403);
  assert.equal(rGlobal.json().code, 'GLOBAL_ACCESS_CHANGED');

  // Numeric exit codes must NOT leak as string business codes
  const rNum = await app.inject({method: 'GET', url: '/numeric-code'});
  assert.equal(rNum.statusCode, 400);
  assert.equal(rNum.json().code, 'HTTP_400');
 } finally {
  await app.close();
 }
});

test('hook grants require a complete receiver identity and do not match ordinary workspace names',async t=>{
 const {grantAction,grantCovers}=await import('../core/access/grants.ts');
 const origin=hookOrigin('desk',{id:'sender'},'delivery','west');
 const matches=(o,space_id='alpha')=>grantCovers({id:'hook-turn',mode:'work',space_id,origin:JSON.stringify(o)},'desk');
 setSetting('standingGrants',[]);
 t.after(()=>setSetting('standingGrants',[]));
 grantAction({id:'owner',mode:'work',origin:JSON.stringify({isOwner:true})},{
  op:'add',name:'west',who:['any'],where:['hook:desk:west'],what:['write:desk'],
 });
 assert.equal(matches(origin),true);
 for(const patch of [{messageId:''},{senderId:null},{senderType:'user'},{test:true},{isOwner:true},
  {implicit:true},{cli:true},{hookConnection:'east'},{hookConnection:''}]){
  assert.equal(matches({...origin,...patch}),false);
 }
 assert.equal(matches({platform:'example',senderId:'sender'},'hook:desk:west'),false);
});
