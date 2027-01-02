import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after} from 'node:test';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-perm-painpoints-'));
const originalCwd = process.cwd();
const appDir = join(root, 'app');
const dataDir = join(root, 'data');
for (const d of [
 appDir,
 join(dataDir, 'secrets'),
 join(dataDir, 'spaces/private/workspace'),
 join(dataDir, 'spaces/co-acme/workspace'),
]) mkdirSync(d, {recursive: true});

process.env.HERALD_DATA = dataDir;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Herald'},
 owner: {name: 'Owner'},
 mode: 'team',
 defaultLocale: 'zh-CN',
 github: {account: 'owner-acct'},
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
writeFileSync(join(dataDir, 'secrets', 'github-token'), 'ghp_test_token_1234567890', {mode: 0o600});
process.chdir(appDir);

const {db, now, setSetting, saveCredential} = await import('../core/store.ts');
const {actorForUserId} = await import('../core/auth/actor.ts');
const {collabRoutes} = await import('../core/api/collab.ts');
const {registerChat} = await import('../core/conversation/chats.ts');
const {agentBudgetOk, collabState, effectiveBotBudget, isIgnoredSender} = await import('../core/conversation/collab.ts');
const {receive} = await import('../core/conversation/inbound/routing.ts');
const {flushInbound} = await import('../core/conversation/inbound/admission.ts');
const {grantAction, grantCovers, useGrant} = await import('../core/access/grants.ts');
const {hookOrigin} = await import('../core/access/who.ts');
const {requireApproval, decideApproval, fingerprint} = await import('../core/access/approvals.ts');
const {githubTool} = await import('../core/tools/github.ts');
const {gitlabTool} = await import('../core/tools/gitlab.ts');

const ts0 = now();
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('co-acme','Acme','company',?)").run(ts0);
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('other','Other','company',?)").run(ts0);

after(() => {
 process.chdir(originalCwd);
 try { db.close(); } catch {}
 rmSync(root, {recursive: true, force: true});
});

function createWorker(origin, space = 'private', mode = 'work') {
 const id = randomUUID(), token = randomUUID(), stamp = now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,approved,origin,created,updated,attempts)
  VALUES(?,?,'t','p','running',?,?,?,?,?,1)`)
  .run(id, space, mode, mode === 'work' ? stamp : null, JSON.stringify(origin), stamp, stamp);
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(token, id, space, Date.now() + 60000);
 return {task: db.prepare('SELECT * FROM tasks WHERE id=?').get(id), task_id: id, space_id: space, token};
}

test('1. ignoredSenders zero-task hard block, chatBotBudgets per-chat override, and standingGrant budget relaxation', async () => {
 const app = fastify();
 app.addHook('onRequest', async req => {
  req.actor = actorForUserId(String(req.headers['x-test-user'] || 'owner'));
 });
 collabRoutes(app);
 try {
  // API allows botRepliesPerHour up to 500, chatBotBudgets (0 = unlimited), and ignoredSenders.
  const putRes = await app.inject({
   method: 'PUT',
   url: '/api/collab/settings',
   headers: {'x-test-user': 'owner'},
   payload: {
    botRepliesPerHour: 120,
    chatBotBudgets: {oc_unlimited: 0, oc_custom: 5},
    ignoredSenders: ['ou_spam_bot', 'ou_spam_bot', 'ou_noise_bot'],
   },
  });
  assert.equal(putRes.statusCode, 200, putRes.body);
  const state = collabState(true);
  assert.equal(state.settings.botRepliesPerHour, 120);
  assert.deepEqual(state.settings.chatBotBudgets, {oc_unlimited: 0, oc_custom: 5});
  assert.deepEqual(state.settings.ignoredSenders, ['ou_spam_bot', 'ou_noise_bot']);
  assert.equal(isIgnoredSender('ou_spam_bot'), true);
  assert.equal(isIgnoredSender('ou_real_user'), false);

  // Code-level ignoredSenders intercepts in receive() BEFORE creating any task.
  registerChat('app1', 'co-acme', 'oc_spam_room', {name: 'Hackathon', kind: 'group', member: 1});
  const channel = {id: 'feishu', label: 'Feishu', appName: 'Feishu', deliver: async () => ({}), cards: []};
  const tasksBefore = db.prepare('SELECT COUNT(*) n FROM tasks').get().n;

  await receive(channel, 'co-acme', {appId: 'app1', ownerId: 'ou_owner'}, {
   messageId: 'm_spam_direct', chatId: 'oc_spam_room', senderId: 'ou_spam_bot', senderName: 'SpamBot', senderType: 'app',
   text: '@Herald please process spam 1', mentions: ['bot_1'], replyTo: null, threadId: null, created: now(), isPrivate: false, source: 'event',
  }, {self: 'bot_1'});
  await receive(channel, 'co-acme', {appId: 'app1', ownerId: 'ou_owner'}, {
   messageId: 'm_spam_ambient', chatId: 'oc_spam_room', senderId: 'ou_spam_bot', senderName: 'SpamBot', senderType: 'app',
   text: 'unaddressed spam flood', mentions: [], replyTo: null, threadId: null, created: now(), isPrivate: false, source: 'event',
  }, {self: 'bot_1'});
  await flushInbound();

  for (const mid of ['m_spam_direct', 'm_spam_ambient']) {
   const row = db.prepare('SELECT handled,task_id FROM chat_messages WHERE message_id=?').get(mid);
   assert.equal(row.handled, 'ignored');
   assert.equal(row.task_id, null);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, tasksBefore);

  // Budget checks: global low limit vs chatBotBudgets=0 (unlimited) vs standingGrant relaxation.
  setSetting('collab', {
   botRepliesPerHour: 1,
   chatBotBudgets: {oc_unlimited: 0, oc_custom: 3},
   ignoredSenders: ['ou_spam_bot'],
  });
  let seedSeq = 0;
  const seedBotRuns = (chatId, count) => {
   for (let i = 0; i < count; i++) {
    const seq = ++seedSeq;
    const tid = `t_b_${chatId}_${seq}`;
    const ts = now();
    db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'co-acme','b','b','complete','qa',?,?,?)")
     .run(tid, JSON.stringify({appId: 'app1', chatId}), ts, ts);
    db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit,task_id)
     VALUES(?,'co-acme','app1',?,?,'u_bot','Bot','app','hi','[]',?,'event',1,0,0,?)`)
     .run(`m_b_${chatId}_${seq}`, chatId, `mid_b_${chatId}_${seq}`, ts, tid);
   }
  };
  seedBotRuns('oc_normal', 1);
  assert.equal(agentBudgetOk('app1', 'oc_normal'), false);

  seedBotRuns('oc_unlimited', 5);
  assert.equal(effectiveBotBudget('oc_unlimited'), null);
  assert.equal(agentBudgetOk('app1', 'oc_unlimited'), true);

  seedBotRuns('oc_custom', 2);
  assert.equal(agentBudgetOk('app1', 'oc_custom'), true);
  seedBotRuns('oc_custom', 1);
  assert.equal(agentBudgetOk('app1', 'oc_custom'), false);

  // Chat covered by a live standingGrant gets automatic budget relaxation.
  seedBotRuns('oc_granted_research', 5);
  assert.equal(agentBudgetOk('app1', 'oc_granted_research'), false);
  const ownerTask = {id: 'o_g1', mode: 'work', origin: JSON.stringify({isOwner: true})};
  grantAction(ownerTask, {op: 'add', name: 'research-group', where: ['oc_granted_research'], who: ['agents'], what: ['request']});
  assert.ok((effectiveBotBudget('oc_granted_research') || 0) >= 100);
  assert.equal(agentBudgetOk('app1', 'oc_granted_research'), true);
 } finally {
  await app.close();
 }
});

test('2. standingGrants webhook scoping binds explicit hook:<ext>:<conn> while staying opt-in by default', async () => {
 const ownerTask = {id: 'owner-grant-mgr', mode: 'work', origin: JSON.stringify({isOwner: true})};
 setSetting('standingGrants', []);

 // Ordinary space-scoped grant must NOT cover a webhook task (default safe).
 grantAction(ownerTask, {op: 'add', name: 'ordinary-private', where: ['private'], who: ['any'], what: ['request', 'write:desk']});
 const hookTaskWest = {
  id: 'h_west_1', space_id: 'private', mode: 'work',
  origin: JSON.stringify(hookOrigin('desk', {id: 'peer-agent'}, 'deliv-1', 'west')),
 };
 const hookTaskOther = {
  id: 'h_other_1', space_id: 'private', mode: 'work',
  origin: JSON.stringify(hookOrigin('desk', {id: 'peer-agent'}, 'deliv-2', 'other-conn')),
 };
 assert.equal(grantCovers(hookTaskWest, 'desk'), false);
 assert.equal(useGrant(hookTaskWest, 'request', 'from webhook'), null);

 // Explicit hook:desk:west grant covers matching connection ONLY, still blocking NEVER_GRANTED ops.
 grantAction(ownerTask, {op: 'add', name: 'west-hook', where: ['hook:desk:west'], who: ['agents'], what: ['request', 'write:desk']});
 assert.equal(grantCovers(hookTaskWest, 'desk'), true);
 assert.ok(useGrant(hookTaskWest, 'request', 'west delivery'));
 assert.equal(useGrant(hookTaskWest, 'github:delete', 'never allowed'), null);
 assert.equal(grantCovers(hookTaskOther, 'desk'), false);
 assert.equal(useGrant(hookTaskOther, 'request', 'other conn'), null);

 // Reject wildcard hook scopes.
 assert.throws(() => grantAction(ownerTask, {op: 'add', name: 'bad-hook', where: ['hook:*'], who: ['agents'], what: ['request']}));
});

test('4. GitHub & GitLab: Owner private seat routine dev unlocked, disaster redlines strictly blocked', async () => {
 const ownerPriv = createWorker({platform: 'dashboard', userId: 'owner', isOwner: true}, 'private');
 const memberDel = createWorker({platform: 'feishu', appId: 'app1', chatId: 'oc_co', senderId: 'ou_bob', senderType: 'user', delegated: true}, 'co-acme');

 // ---- GitHub ----
 const ghRequests = [];
 const originalFetch = globalThis.fetch;
 globalThis.fetch = async (url, opts) => {
  ghRequests.push({method: opts?.method, url: String(url), body: opts?.body ? JSON.parse(opts.body) : null});
  return new Response(JSON.stringify({ok: true}), {status: 200, headers: {'content-type': 'application/json'}});
 };
 try {
  // Allowed routine dev operations for Owner private seat:
  assert.equal((await githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo/git/refs/heads/feat/old-branch'})).ok, true);
  assert.equal((await githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo/git/refs/tags/v0.1-temp'})).ok, true);
  assert.equal((await githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo/issues/comments/42'})).ok, true);
  assert.equal((await githubTool(ownerPriv, {action: 'patch', path: '/repos/owner-acct/demo/git/refs/heads/feat/rebase', data: {sha: 'abc1234', force: true}})).ok, true);

  // Disaster redlines ALWAYS blocked (403) even for Owner private seat:
  await assert.rejects(() => githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo'}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'post', path: '/repos/owner-acct/demo/transfer', data: {new_owner: 'other'}}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'patch', path: '/repos/owner-acct/demo', data: {private: false}}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'patch', path: '/repos/owner-acct/demo', data: {visibility: 'public'}}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'put', path: '/repos/owner-acct/demo/collaborators/alice', data: {permission: 'admin'}}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo/git/refs/heads/main'}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'patch', path: '/repos/owner-acct/demo/git/refs/heads/main', data: {sha: 'abc1234', force: true}}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo/branches/main/protection'}), {statusCode: 403});
  await assert.rejects(() => githubTool(ownerPriv, {action: 'delete', path: '/repos/owner-acct/demo/rulesets/1'}), {statusCode: 403});
 } finally {
  globalThis.fetch = originalFetch;
 }

 // ---- GitLab (real local HTTP server for curl) ----
 const glHits = [];
 const server = createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
   glHits.push({method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null});
   res.writeHead(200, {'content-type': 'application/json'});
   res.end(JSON.stringify({merged: true, method: req.method, url: req.url}));
  });
 });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const port = server.address().port;
 saveCredential('co-acme', 'gitlab', {enabled: true, baseUrl: `http://127.0.0.1:${port}`, token: 'glpat_test_123'});
 try {
  // Owner private seat: merge MR, approve MR, trigger pipeline, delete feature branch & note.
  assert.equal((await gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'put', path: '/projects/grp%2Fapp/merge_requests/12/merge'})).ok, true);
  assert.equal((await gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'post', path: '/projects/grp%2Fapp/merge_requests/12/approve'})).ok, true);
  assert.equal((await gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'post', path: '/projects/grp%2Fapp/pipeline', data: {ref: 'feat-1'}})).ok, true);
  assert.equal((await gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'delete', path: '/projects/grp%2Fapp/repository/branches/feat-old'})).ok, true);
  assert.equal((await gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'delete', path: '/projects/grp%2Fapp/merge_requests/12/notes/99'})).ok, true);

  // Non-owner delegated task still cannot merge/approve MR or delete branch.
  await assert.rejects(() => gitlabTool(memberDel, {action: 'put', path: '/projects/grp%2Fapp/merge_requests/12/merge'}), {statusCode: 403});
  await assert.rejects(() => gitlabTool(memberDel, {action: 'delete', path: '/projects/grp%2Fapp/repository/branches/feat-old'}), {statusCode: 403});

  // Disaster redlines ALWAYS blocked (403) even for Owner private seat:
  await assert.rejects(() => gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'delete', path: '/projects/grp%2Fapp'}), {statusCode: 403});
  await assert.rejects(() => gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'put', path: '/projects/grp%2Fapp', data: {visibility: 'public'}}), {statusCode: 403});
  await assert.rejects(() => gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'delete', path: '/projects/grp%2Fapp/repository/branches/main'}), {statusCode: 403});
  await assert.rejects(() => gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'delete', path: '/projects/grp%2Fapp/protected_branches/main'}), {statusCode: 403});
  await assert.rejects(() => gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'post', path: '/projects/grp%2Fapp/members', data: {access_level: 50}}), {statusCode: 403});
  await assert.rejects(() => gitlabTool(ownerPriv, {spaceId: 'co-acme', action: 'put', path: '/projects/grp%2Fapp/transfer', data: {namespace: 'other'}}), {statusCode: 403});
 } finally {
  server.close();
 }
});

test('5. approvals deduplicate by (task_id, tool, fingerprint) without 409 interlock across distinct objects', async () => {
 const w = createWorker({platform: 'dashboard', userId: 'owner', isOwner: true}, 'private');
 const fpA = fingerprint({target: 'pr-1'});
 const fpB = fingerprint({target: 'pr-2'});

 // Request approval for object A (timeout immediately -> creates pending A).
 await assert.rejects(() => requireApproval(w.task, 'github', fpA, 'Merge PR #1', 0), {statusCode: 409});
 // Request approval for distinct object B on the SAME task + SAME tool -> creates a second pending approval, no cross-object interlock!
 await assert.rejects(() => requireApproval(w.task, 'github', fpB, 'Merge PR #2', 0), {statusCode: 409});

 const pending = db.prepare("SELECT id,fingerprint FROM op_approvals WHERE task_id=? AND tool='github' AND status='pending' ORDER BY rowid").all(w.task_id);
 assert.equal(pending.length, 2);
 assert.equal(pending[0].fingerprint, fpA);
 assert.equal(pending[1].fingerprint, fpB);

 // Same object A requested again reuses the existing pending row (does not create a 3rd row).
 await assert.rejects(() => requireApproval(w.task, 'github', fpA, 'Merge PR #1', 0), {statusCode: 409});
 assert.equal(db.prepare("SELECT COUNT(*) n FROM op_approvals WHERE task_id=? AND tool='github' AND status='pending'").get(w.task_id).n, 2);

 // Approving A and B independently allows both to complete cleanly.
 decideApproval(pending[0].id, true);
 decideApproval(pending[1].id, true);
 assert.equal(await requireApproval(w.task, 'github', fpA, 'Merge PR #1', 0), pending[0].id);
 assert.equal(await requireApproval(w.task, 'github', fpB, 'Merge PR #2', 0), pending[1].id);
});
