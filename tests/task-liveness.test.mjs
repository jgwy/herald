// Adopt live containers after restarts and reclaim stalled execution slots.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';

const dir = mkdtempSync(join(tmpdir(), 'herald-liveness-'));
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN'});
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');
const {recoveryAction, patrolDecision, callStarted, callEnded, inflight, STALL_MS} = await import('../core/tasks/liveness.ts');
const {patrol, running} = await import('../core/tasks/scheduler.ts');
db.exec('PRAGMA foreign_keys=OFF');

test('after a restart: live executors are adopted, the rest requeued or blocked', () => {
 assert.equal(recoveryAction({where: 'host', driverAlive: true, containerRunning: true, uncertain: false}), 'adopt-host');
 assert.equal(recoveryAction({where: 'container', driverAlive: false, containerRunning: true, uncertain: true}), 'adopt-container');
 assert.equal(recoveryAction({where: 'host', driverAlive: false, containerRunning: true, uncertain: false}), 'requeue');
 assert.equal(recoveryAction({where: 'container', driverAlive: false, containerRunning: false, uncertain: true}), 'block');
});

test('patrol verdicts: silence, a call in flight, run limits by mode, CLI exempt from the run limit', () => {
 const now = Date.parse('2026-12-17T12:00:00Z');
 const ago = (m) => new Date(now - m * 60e3).toISOString();
 const base = {now, updated: ago(1), inflight: 0, mode: 'qa', cli: false};
 assert.equal(patrolDecision({...base, heartbeat: ago(5), started: ago(10)}), null);
 assert.equal(patrolDecision({...base, heartbeat: ago(16), started: ago(20)}), 'stalled');
 assert.equal(patrolDecision({...base, heartbeat: ago(40), started: ago(45), inflight: 1}), null, 'a long tool call is alive');
 assert.equal(patrolDecision({...base, heartbeat: ago(1), started: ago(61)}), 'overtime');
 assert.equal(patrolDecision({...base, mode: 'work', heartbeat: ago(1), started: ago(170)}), null);
 assert.equal(patrolDecision({...base, mode: 'work', heartbeat: ago(1), started: ago(181)}), 'overtime');
 assert.equal(patrolDecision({...base, cli: true, heartbeat: ago(1), started: ago(300)}), null);
 assert.equal(patrolDecision({...base, heartbeat: null, started: null, updated: ago(20)}), 'stalled', 'old rows judged by updated');
 callStarted('x');
 callStarted('x');
 callEnded('x');
 assert.equal(inflight.get('x'), 1);
 callEnded('x');
 assert.equal(inflight.has('x'), false);
});

test('the patrol requeues a stuck run, blocks one with an unconfirmed operation', async () => {
 const old = new Date(Date.now() - STALL_MS - 60e3).toISOString();
 for (const id of ['s1', 's2']) {
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,heartbeat_at,run_started,executor) VALUES(?,'co','t','p','running','qa','{}',?,?,?,?,'codex')")
   .run(id, old, old, old, old);
  const p = new EventEmitter();
  Object.assign(p, {taskId: id, executor: 'none', kill() {}});
  running.set(id, p);
 }
 db.prepare("INSERT INTO operations(id,task_id,tool,status,created) VALUES('op1','s2','x','pending',?)").run(old);
 await patrol();
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='s1'").get().status, 'queued');
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='s2'").get().status, 'blocked');
 assert.match(db.prepare("SELECT message FROM events WHERE task_id='s1' ORDER BY id DESC").get().message, /巡检/);
 for (const id of ['s1', 's2']) running.delete(id);
});

test('recovery never relaunches a local worker when the engine cannot be queried',async t=>{
 const {recoverRunningTasks}=await import('../core/tasks/lifecycle.ts');
 const oldPath=process.env.PATH;
 t.after(()=>{process.env.PATH=oldPath;});
 process.env.PATH=dir;
 const ts=new Date().toISOString();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,executor,container,attempts) VALUES('unverified','co','a','b','running','qa','{}',?,?,'unknown','lost-worker',1)").run(ts,ts);
 db.prepare("INSERT INTO worker_tokens VALUES('stale','unverified','co',?)").run(Date.now()+60000);
 await recoverRunningTasks();
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='unverified'").get().status,'blocked');
 assert.equal(db.prepare("SELECT count(*) n FROM worker_tokens WHERE task_id='unverified'").get().n,0);
});

// The requeue kicks the scheduler, whose wake timer would keep the test process alive.
after(() => setTimeout(() => process.exit(0), 50));
