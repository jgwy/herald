import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import test, {after} from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'herald-approval-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN'});
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 1));
const {db, now} = await import('../core/store.ts');
const {requireApproval, decideApproval, onApprovedAfterEnd,onApprovalRequest} = await import('../core/access/approvals.ts');
const {recorded, recoverApprovalWaits} = await import('../core/tasks/operations.ts');
after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });

function writeFixture() {
 const id = randomUUID(), stamp = now(), args = {tool: 'publish', doc: 'announcement'};
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,created,updated,attempts)
  VALUES(?,'private','publish','publish','running','work',?,?,1)`).run(id, stamp, stamp);
 const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 const worker = {task, task_id: id, space_id: 'private'};
 const writes = [];
 const call = (wait = 0) => recorded(worker, args, async () => {
  await requireApproval(task, 'publish', 'doc', 'publish document', wait);
  writes.push(args.doc);
  return {ok: true};
 });
 const approval = () => db.prepare('SELECT * FROM op_approvals WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(id);
 const operation = () => db.prepare('SELECT * FROM operations WHERE task_id=?').get(id);
 return {id, worker, args, writes, call, approval, operation};
}

test('operation approval cards omit the private title of a member Web turn',async t=>{
 const f=writeFixture();
 db.prepare("UPDATE tasks SET title='private first line',origin=? WHERE id=?").run(JSON.stringify({platform:'web',webThread:'personal'}),f.id);
 let preview;
 onApprovalRequest((body,_ref,_id,rich)=>{preview=JSON.stringify({body,rich});});
 t.after(()=>onApprovalRequest(()=>{}));
 await assert.rejects(f.call(),{statusCode:409});
 assert.match(preview,/网页对话/);
 assert.match(preview,/publish document/);
 assert.doesNotMatch(preview,/private first line/);
});

test('approval wait, refusal, a fresh decision and same-task retry', async () => {
 const f = writeFixture();
 await assert.rejects(f.call(), {statusCode: 409});
 assert.equal(f.operation().status, 'failed');
 decideApproval(f.approval().id, false, 'later');
 await assert.rejects(f.call(), /later/);
 assert.equal(f.approval().status, 'closed');
 const wait = f.call(30);
 assert.equal(f.operation().status, 'awaiting_approval');
 await assert.rejects(f.call(), /正在等待批准/);
 decideApproval(f.approval().id, true);
 assert.deepEqual(await wait, {ok: true});
 assert.deepEqual(await f.call(), {ok: true});
 assert.deepEqual(f.writes, ['announcement']);
});

test('bulk cancellation voids pending and approved operations, including a live waiter', async () => {
 const a = writeFixture(), b = writeFixture();
 const wait = a.call(30);
 await assert.rejects(b.call(), {statusCode: 409});
 decideApproval(b.approval().id, true);
 let followups = 0;
 onApprovedAfterEnd(() => followups++);
 db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id IN (?,?)").run(now(), a.id, b.id);
 assert.throws(() => decideApproval(a.approval().id, true), {statusCode: 409});
 await assert.rejects(wait, /已停止/);
 await assert.rejects(b.call(), /已停止/);
 for (const f of [a, b]) {
  assert.equal(f.approval().status, 'closed');
  assert.deepEqual(f.writes, []);
 }
 assert.equal(followups, 0);
});

test('restart only recovers actions known to be waiting for approval', async () => {
 const f = writeFixture();
 await assert.rejects(f.call(), {statusCode: 409});
 db.prepare("UPDATE operations SET status='awaiting_approval' WHERE task_id=?").run(f.id);
 const other = writeFixture();
 await assert.rejects(recorded(other.worker, other.args, async () => { throw new Error('connection lost'); }));
 recoverApprovalWaits();
 assert.equal(f.operation().status, 'failed');
 assert.equal(other.operation().status, 'unknown');
 await assert.rejects(other.call(), /未确认/);
 decideApproval(f.approval().id, true);
 await f.call();
 assert.deepEqual(f.writes, ['announcement']);
});

test('a completed request still allows an approved follow-up; a paused request does not', async () => {
 const complete = writeFixture(), paused = writeFixture();
 for (const f of [complete, paused]) await assert.rejects(f.call(), {statusCode: 409});
 const followups = [];
 onApprovedAfterEnd((row, task) => followups.push([row.id, task.id]));
 db.prepare("UPDATE tasks SET status='complete',updated=? WHERE id=?").run(now(), complete.id);
 db.prepare("UPDATE tasks SET status='paused',updated=? WHERE id=?").run(now(), paused.id);
 assert.equal(decideApproval(complete.approval().id, true).followUp, true);
 assert.throws(() => decideApproval(paused.approval().id, true), {statusCode: 409});
 assert.deepEqual(followups, [[complete.approval().id, complete.id]]);
});

test('direct approval is one-use, owner-only and separate from ordinary and cross-task decisions', async () => {
 const {ownerDesk}=await import('../core/broker/desk.ts');
 const a=writeFixture(),b=writeFixture();
 const request=(f,opts)=>requireApproval(f.worker.task,'publish','bundle','publish bundle',0,opts);
 await assert.rejects(request(a,{}),{statusCode:409});
 const ordinary=a.approval().id;
 decideApproval(ordinary,true);
 await assert.rejects(request(a,{direct:true,anyTask:true,op:'publish'}),{statusCode:409});
 const direct=a.approval();
 assert.notEqual(direct.id,ordinary);
 assert.equal(direct.direct,1);
 const group={task:{...b.worker.task,origin:JSON.stringify({isOwner:true,chatId:'group'})}};
 assert.ok(!(await ownerDesk(group,{action:'op'})).pending.some(row=>row.id===direct.id));
 assert.ok(!(await ownerDesk(group,{action:'pending'})).operations.some(row=>row.id===direct.id));
 for(const approve of [true,false])
  await assert.rejects(ownerDesk(b.worker,{action:'op',id:direct.id,approve}),{statusCode:403});
 decideApproval(direct.id,true);
 await assert.rejects(request(b,{direct:true,anyTask:true}),{statusCode:409});
 assert.equal(await request(a,{direct:true}),direct.id);
 assert.equal(await request(a,{}),ordinary);
 await assert.rejects(request(a,{direct:true}),{statusCode:409});
 assert.notEqual(a.approval().id,direct.id);
});
