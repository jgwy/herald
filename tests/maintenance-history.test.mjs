import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after} from 'node:test';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'maintenance-history-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode:'team', owner:{name:'Owner'}, agent:{name:'Demo'}});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, now, hash} = await import('../core/store.ts');
const {requireApproval, decideApproval, onApprovedAfterEnd, expireApprovals} = await import('../core/access/approvals.ts');
const {runRetention} = await import('../core/tasks/retention.ts');
const {taskCreate, quiescent} = await import('../core/tasks/lifecycle.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {setActor} = await import('../core/auth/guard.ts');

after(async () => {
 // taskCreate schedules a coalesced scheduler pass with setImmediate.
 await quiescent(() => new Promise(resolve => setImmediate(resolve)));
 db.close();
 rmSync(dir, {recursive:true, force:true});
});
for (const space of ['quiet', 'busy']) {
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,space,now());
}
const byId = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const ago = ms => new Date(Date.now() - ms).toISOString();
const seed = db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated,session_key,executor)
 VALUES(?,?,?,'test',?,?,?,'reply',?,?,?,'mock')`);

test('nightly sweep preserves a fresh approval after completion and exactly one follow-up consumes it', () => quiescent(async () => {
 const ts = ago(2 * 60e3);
 seed.run('ask','quiet','request','running','work','{}',ts,ts,'conv');
 const asking = byId('ask');
 await assert.rejects(requireApproval(asking, 'tool', 'op', 'one operation', 0), {statusCode:409});
 const approval = db.prepare("SELECT id FROM op_approvals WHERE task_id='ask'").get();
 db.prepare("UPDATE tasks SET status='complete' WHERE id='ask'").run();
 const follows = [];
 onApprovedAfterEnd((_row, task) => {
  follows.push(taskCreate(task.space_id, 'Follow up', 'approved action', 'work', {}, true, task.session_key, _row));
 });
 await runRetention();
 expireApprovals();
 assert.equal(decideApproval(approval.id, true).followUp, true);
 assert.throws(() => decideApproval(approval.id, true), {statusCode:409});
 assert.equal(follows.length, 1);
 const id = await follows[0];
 db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(id);
 seed.run('unrelated','quiet','another sender','running','work','{"senderId":"other"}',ts,ts,'conv');
 await assert.rejects(requireApproval(byId('unrelated'), 'tool','op','same action',0), {statusCode:409});
 assert.equal(db.prepare("SELECT status FROM op_approvals WHERE id=?").get(approval.id).status, 'approved');
 assert.equal(await requireApproval(byId(id), 'tool', 'op', 'one operation', 0), approval.id);
 assert.equal(db.prepare("SELECT status FROM op_approvals WHERE id=?").get(approval.id).status, 'used');
 db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(id);
}));

test('approval expiry applies at decision and consumption, even before the next maintenance pass', async () => {
 const ts = ago(49 * 3600e3);
 seed.run('old','quiet','old','running','work','{}',ts,ts,'old-session');
 for (const status of ['pending','approved']) {
  db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES(?,'old','tool',?,'test',?,?)")
   .run(status, status, status, ts);
 }
 assert.throws(() => decideApproval('pending',true), {statusCode:409});
 await assert.rejects(requireApproval(byId('old'), 'tool','approved','test',0), {statusCode:409});
 assert.deepEqual(db.prepare("SELECT status FROM op_approvals WHERE id IN ('pending','approved')").all().map(r => r.status), ['expired','expired']);
});

test('distill cannot create a question or request any new work through the live broker routes', async t => {
 const app = Fastify();
 lifecycleRoutes(app);
 t.after(() => app.close());
 const ts = now();
 seed.run('digest','quiet','digest','running','distill','{}',ts,ts,'digest');
 const token = randomBytes(24).toString('hex');
 db.prepare("INSERT INTO worker_tokens VALUES(?,'digest','quiet',?)").run(hash(token),Date.now()+60000);
 const rows = () => ['tasks','questions','outbox'].map(name => db.prepare('SELECT COUNT(*) n FROM '+name).get().n);
 const before = rows();
 for (const url of ['/question','/request']) {
  const response = await app.inject({url, method:'POST', headers:{authorization:'Bearer '+token}, payload:{question:'question',title:'request',prompt:'work'}});
  assert.equal(response.statusCode,403);
 }
 assert.deepEqual(rows(),before);
 db.prepare("UPDATE tasks SET status='complete' WHERE id='digest'").run();
});

test('bounded dashboard and paged search both find quiet spaces under load with the same RBAC', async t => {
 const {stateRoutes} = await import('../core/api/state.ts');
 const app = Fastify();
 t.after(() => app.close());
 app.addHook('onRequest', async req => {
  const owner = req.headers.role === 'owner';
  setActor(req, {userId:owner?'owner':'alice',role:owner?'owner':'member',isOwner:owner,
   spaces:owner?['private','shared','quiet','busy']:['quiet']});
 });
 stateRoutes(app);
 const ts = now();
 const old = ago(40*86400e3);
 const recent = ago(86400e3);
 const group = JSON.stringify({chatId:'room'});
 db.exec('BEGIN');
 for (let i=0;i<56;i++) {
  seed.run('arch-'+i,'quiet','Historical marker','complete','work',group,old,old,null);
 }
 seed.run('private-peer','quiet','Historical marker','complete','work',JSON.stringify({platform:'web',userId:'bob'}),old,old,null);
 seed.run('private-space','busy','Historical marker','complete','work',group,old,old,null);
 seed.run('quiet-match','quiet','Visible quiet','complete','work',group,recent,recent,null);
 for (let i=0;i<3000;i++) {
  seed.run('listen-'+i,'busy','Overheard','complete','qa','{"implicit":true,"chatId":"other"}',ts,ts,null);
 }
 db.exec('COMMIT');
 const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE space_id=? AND created>? ORDER BY created DESC,id DESC LIMIT 25').all('quiet',old);
 assert.ok(plan.some(r=>/tasks_space_created_id/.test(r.detail)));
 async function get(url, role='member') {
  const res = await app.inject({url,headers:{role}});
  assert.equal(res.statusCode,200);
  return res.json();
 }
 const start = performance.now();
 const summary = await get('/api/state','owner');
 t.diagnostic('dashboard with 3,000 newer rows: '+(performance.now()-start).toFixed(1)+' ms');
 assert.ok(summary.tasks.some(r=>r.id==='quiet-match'));
 assert.equal(summary.tasks.filter(r=>r.category==='listen').length,50);
 assert.ok(summary.tasks.length<150);
 assert.ok(!summary.tasks.some(r=>r.id.startsWith('arch-')));
 const url = '/api/tasks?space=quiet&kind=task&filter=complete&q=historical';
 const page1 = await get(url);
 assert.equal(page1.tasks.length,50);
 assert.ok(page1.hasMore);
 const last = page1.tasks.at(-1);
 const page2 = await get(url+'&'+new URLSearchParams({before:last.created,id:last.id}));
 assert.equal(page2.hasMore,false);
 const rows = [...page1.tasks,...page2.tasks];
 assert.equal(rows.length,56);
 assert.equal(new Set(rows.map(r=>r.id)).size,56);
 assert.ok(rows.every(row=>row.id.startsWith('arch-')));
 assert.equal((await get('/api/tasks?space=busy&q=historical')).tasks.length,0);
 assert.equal((await get('/api/tasks?space=quiet&q=visible')).tasks[0].id,'quiet-match');
 assert.deepEqual((await get('/api/tasks?q=QUIET-MA')).tasks.map(t => t.id), ['quiet-match']);
 assert.equal((await get('/api/tasks?q=private-')).tasks.length, 0);
 assert.equal((await get('/api/tasks?q=%25')).tasks.length, 0);
});
