import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test, {after} from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'herald-task-fsm-'));
process.env.HERALD_DATA = join(dir, 'data');
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}, defaultLocale: 'zh-CN', extensions: []});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, now, setSetting} = await import('../core/store.ts');
const {domainEvents} = await import('../core/events/bus.ts');
const {TASK_STATUSES, ALLOWED_TRANSITIONS, canTransition, controlTask, isTaskStatus, transitionTask} = await import('../core/tasks/fsm.ts');
const {
 MAX_TIMEOUT_MS,
 activeWakeTimer,
 armWakeTimer,
 computeWakeDelayMs,
 nudgeWakeTimer,
 stopWakeTimer,
 wakeScheduleStatus,
} = await import('../core/tasks/longwake.ts');
const {compacting, hasActiveWorkers, quiescent, running} = await import('../core/tasks/lifecycle.ts');
const {pickNext} = await import('../core/tasks/dispatch.ts');
const {watchRules} = await import('../core/tasks/upkeep.ts');

after(() => {
 stopWakeTimer();
 running.clear();
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

function seedTask(id, status, extra = {}) {
 const ts = extra.updated || now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,attempts,next_wake,session_key)
  VALUES(?,'private',?,?,?,'work',?,?,?,?,?,?)`).run(
  id,
  extra.title || `Task ${id}`,
  extra.prompt || 'Do work',
  status,
  JSON.stringify(extra.origin || {platform: 'dashboard', isOwner: true}),
  extra.created || ts,
  ts,
  extra.attempts ?? 0,
  extra.next_wake ?? null,
  extra.session_key ?? `sess-${id}`,
 );
}

test('FSM transition graph validates legal and illegal edges across all canonical statuses', () => {
 assert.deepEqual([...TASK_STATUSES], [
  'awaiting_approval',
  'queued',
  'running',
  'scheduled',
  'blocked',
  'paused',
  'complete',
  'cancelled',
 ]);
 for (const status of TASK_STATUSES) {
  assert.equal(isTaskStatus(status), true);
  assert.ok(Array.isArray(ALLOWED_TRANSITIONS[status]));
 }
 assert.equal(isTaskStatus('unknown_status'), false);

 // Key legal lifecycle edges
 assert.equal(canTransition('awaiting_approval', 'queued'), true);
 assert.equal(canTransition('awaiting_approval', 'cancelled'), true);
 assert.equal(canTransition('queued', 'running'), true);
 assert.equal(canTransition('queued', 'scheduled'), true);
 assert.equal(canTransition('running', 'complete'), true);
 assert.equal(canTransition('running', 'blocked'), true);
 assert.equal(canTransition('running', 'scheduled'), true);
 assert.equal(canTransition('running', 'queued'), true);
 assert.equal(canTransition('scheduled', 'running'), true);
 assert.equal(canTransition('scheduled', 'scheduled'), true);
 assert.equal(canTransition('blocked', 'queued'), true);
 assert.equal(canTransition('blocked', 'paused'), true);
 assert.equal(canTransition('paused', 'queued'), true);

 // Key disallowed edges
 assert.equal(canTransition('awaiting_approval', 'running'), false);
 assert.equal(canTransition('awaiting_approval', 'complete'), false);
 assert.equal(canTransition('queued', 'complete'), false);
 assert.equal(canTransition('paused', 'running'), false);
 assert.equal(canTransition('complete', 'cancelled'), false);
 assert.equal(canTransition('complete', 'running'), false);
 for (const target of TASK_STATUSES) {
  assert.equal(canTransition('complete', target), false, `complete must be terminal (cannot go to ${target})`);
  assert.equal(canTransition('cancelled', target), false, `cancelled must be terminal (cannot go to ${target})`);
 }
});

test('transitionTask enforces atomic CAS, attempts check, allowlisted columns, origin JSON ops, and state publication', () => {
 const published = [];
 const off = domainEvents.onTaskState(ev => published.push(ev));
 try {
  seedTask('fsm-1', 'awaiting_approval', {attempts: 0});

  // Disallowed transition leaves DB untouched and does not publish
  const bad = transitionTask('fsm-1', 'running');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'disallowed');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('fsm-1').status, 'awaiting_approval');
  assert.equal(published.length, 0);

  // throwOnInvalid option throws cleanly
  assert.throws(() => transitionTask('fsm-1', 'complete', {throwOnInvalid: true}), /Disallowed task transition/);

  // Approve: awaiting_approval -> queued
  const approved = transitionTask('fsm-1', 'queued', {from: 'awaiting_approval', set: {approved: now()}});
  assert.equal(approved.ok, true);
  assert.equal(published.length, 1);
  assert.equal(published[0].taskId, 'fsm-1');

  // Claim with wrong expectedAttempts fails with cas_conflict
  const wrongAttempt = transitionTask('fsm-1', 'running', {from: 'queued', expectedAttempts: 99, set: {attempts: 100}});
  assert.equal(wrongAttempt.ok, false);
  assert.equal(wrongAttempt.reason, 'cas_conflict');
  assert.equal(db.prepare('SELECT status, attempts FROM tasks WHERE id=?').get('fsm-1').status, 'queued');

  // Claim with matching attempts and originSet
  const claimed = transitionTask('fsm-1', 'running', {
   from: ['queued', 'scheduled'],
   expectedAttempts: 0,
   publish: false,
   originSet: {executor: 'codex', executorAuto: true, executorProfileAuto: null},
   set: {attempts: 1, executor: 'codex', run_started: now(), heartbeat_at: now()},
  });
  assert.equal(claimed.ok, true);
  assert.equal(published.length, 1, 'publish: false must not emit duplicate taskState event');
  const rowRunning = db.prepare('SELECT status, attempts, executor, origin FROM tasks WHERE id=?').get('fsm-1');
  assert.equal(rowRunning.status, 'running');
  assert.equal(rowRunning.attempts, 1);
  assert.equal(JSON.parse(rowRunning.origin).executorAuto, true);
  assert.equal(JSON.parse(rowRunning.origin).executorProfileAuto, null);

  // Re-claim with stale from='queued' fails with cas_conflict
  const staleFrom = transitionTask('fsm-1', 'running', {from: 'queued', expectedAttempts: 1});
  assert.equal(staleFrom.ok, false);
  assert.equal(staleFrom.reason, 'cas_conflict');

  // Unknown column throws rather than executing unallowlisted SQL
  assert.throws(() => transitionTask('fsm-1', 'complete', {set: {['evil_col']: 'x'}}), /Disallowed task update column/);

  // Complete with originRemove
  const completed = transitionTask('fsm-1', 'complete', {
   from: 'running',
   expectedAttempts: 1,
   originRemove: ['executor', 'executorAuto', 'executorProfileAuto'],
   set: {result: 'Done', next_wake: null},
  });
  assert.equal(completed.ok, true);
  const rowDone = db.prepare('SELECT status, result, origin FROM tasks WHERE id=?').get('fsm-1');
  assert.equal(rowDone.status, 'complete');
  assert.equal(rowDone.result, 'Done');
  assert.equal('executorAuto' in JSON.parse(rowDone.origin), false);

  // Cancelled is strictly terminal
  seedTask('fsm-term', 'queued');
  assert.equal(transitionTask('fsm-term', 'cancelled', {from: 'queued'}).ok, true);
  const revive = transitionTask('fsm-term', 'queued');
  assert.equal(revive.ok, false);
  assert.equal(revive.reason, 'disallowed');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('fsm-term').status, 'cancelled');

  // Missing task returns not_found
  assert.deepEqual(transitionTask('no-such-task', 'queued'), {
   ok: false,
   reason: 'not_found',
   from: null,
   to: 'queued',
  });
 } finally {
  off();
 }
});

test('in-process precision MIN(next_wake) wake timer arms, fires, re-arms, and clamps >24.8d safely', async t => {
 db.prepare("DELETE FROM tasks WHERE status='scheduled'").run();
 stopWakeTimer();

 // 1. Safe clamping above 2^31 - 1 ms (24.85 days)
 const baseMs = Date.parse('2027-01-01T00:00:00.000Z');
 const farIso = new Date(baseMs + 40 * 86400e3).toISOString();
 const farCalc = computeWakeDelayMs(farIso, baseMs);
 assert.equal(farCalc.delayMs, MAX_TIMEOUT_MS);
 assert.equal(farCalc.clamped, true);

 const nearIso = new Date(baseMs + 1500).toISOString();
 const nearCalc = computeWakeDelayMs(nearIso, baseMs);
 assert.equal(nearCalc.delayMs, 1500);
 assert.equal(nearCalc.clamped, false);

 // 2. Clamped timer does not prematurely invoke onWake while target is still in the future
 t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: baseMs});
 try {
  seedTask('wake-far', 'scheduled', {title: 'Far future', next_wake: farIso});
  let wokenCount = 0;
  const armedFar = armWakeTimer(() => { wokenCount++; });
  assert.equal(armedFar?.clamped, true);
  assert.equal(armedFar?.delayMs, MAX_TIMEOUT_MS);

  // Advance by MAX_TIMEOUT_MS (~24.85d): still ~15.15d away -> re-arms, does NOT trigger onWake yet
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  assert.equal(wokenCount, 0, 'clamped intermediate wakeup must re-arm rather than firing early');
  const rearmed = activeWakeTimer();
  assert.ok(rearmed);
  assert.equal(rearmed.clamped, false);
  assert.equal(rearmed.nextWake, farIso);

  // Advance the remaining ~15.15d -> fires right on schedule
  t.mock.timers.tick(rearmed.delayMs);
  assert.equal(wokenCount, 1);
  // Settle wake-far before testing re-arming with newer scheduled tasks
  assert.equal(transitionTask('wake-far', 'running', {from: 'scheduled'}).ok, true);
  assert.equal(transitionTask('wake-far', 'complete', {from: 'running'}).ok, true);

  // 3. Re-arming via nudgeWakeTimer picks up an earlier scheduled task and updates wakeScheduleStatus
  const tEarly = new Date(Date.now() + 200).toISOString();
  const tMid = new Date(Date.now() + 1000).toISOString();
  seedTask('wake-mid', 'scheduled', {title: 'Mid wake', next_wake: tMid});
  armWakeTimer(() => { wokenCount++; });
  assert.equal(activeWakeTimer()?.nextWake, tMid);

  seedTask('wake-early', 'scheduled', {title: 'Early wake', next_wake: tEarly});
  nudgeWakeTimer();
  assert.equal(activeWakeTimer()?.nextWake, tEarly);

  const status = wakeScheduleStatus();
  assert.equal(status.mode, 'in-process');
  assert.equal(status.nextWake, tEarly);
  assert.equal(status.scheduledTasks[0].title, 'Early wake');

  t.mock.timers.tick(199);
  assert.equal(wokenCount, 1);
  t.mock.timers.tick(1);
  assert.equal(wokenCount, 2);

  // Cancelling remaining scheduled tasks clears the timer on nudge
  db.prepare("UPDATE tasks SET status='cancelled', next_wake=NULL WHERE id IN ('wake-far','wake-mid','wake-early')").run();
  assert.equal(nudgeWakeTimer(), null);
  assert.equal(activeWakeTimer(), null);
 } finally {
  stopWakeTimer();
  t.mock.timers.reset();
 }
});

test('compacting handles are separated from task running Map while preserving worker activity and dispatch isolation', () => {
 running.clear();
 assert.equal(running.size, 0);
 assert.equal(compacting.size, 0);
 assert.equal(hasActiveWorkers(), false);

 // Compaction reserves a session without manufacturing a task ID.
 compacting.set('sess-comp', {sessionKey: 'sess-comp', space: 'private', executor: 'codex', background: true});
 assert.equal(running.size, 0, 'running.size must only count real task executions');
 assert.equal([...running.keys()].length, 0);
 assert.equal(compacting.size, 1);
 assert.equal(compacting.has('sess-comp'), true);
 assert.equal(running.has('compact:sess-comp'), false);
 assert.equal(hasActiveWorkers(), true, 'hasActiveWorkers must include active compactions');

 // Real task sits in running without interfering with compacting
 running.set('task-real-1', {taskId: 'task-real-1', sessionKey: 'sess-real', space: 'private', executor: 'codex'});
 assert.equal(running.size, 1);
 assert.deepEqual([...running.keys()], ['task-real-1']);
 assert.equal(compacting.size, 1);

 // Dispatch must treat compacting sessionKey as busy (not double-running the same session)
 db.prepare("DELETE FROM tasks WHERE status IN ('queued','scheduled')").run();
 seedTask('q-comp-sess', 'queued', {session_key: 'sess-comp', origin: {platform: 'dashboard',webThread:'chat'}});
 setSetting('collab', {maxParallel: 4});
 assert.equal(pickNext(new Set()), null, 'queued task on a currently compacting session must wait');

 // Deleting compact handle frees compacting and allows dispatch
 compacting.delete('sess-comp');
 assert.equal(compacting.size, 0);
 assert.equal(running.size, 1);
 assert.equal(pickNext(new Set())?.id, 'q-comp-sess');

 running.clear();
 assert.equal(running.size, 0);
 assert.equal(compacting.size, 0);
 assert.equal(hasActiveWorkers(), false);
});

test('upkeep watchRules does not emit conflicting 3h silent-running alerts (patrol owns running liveness)', () => {
 const fourHoursAgo = new Date(Date.now() - 4 * 3600e3).toISOString();
 seedTask('long-running-1', 'running', {created: fourHoursAgo, updated: fourHoursAgo});
 watchRules();
 const quietEvents = db.prepare("SELECT * FROM events WHERE task_id='long-running-1' AND kind='watch'").all();
 assert.equal(quietEvents.length, 0, 'watchRules must not emit conflicting 3h quiet-run alert');
});

test('no legacy Cryochamber agent, CRYO_NO_SERVICE, or direct status UPDATE regressions remain in owned modules', () => {
 assert.equal(existsSync(join(REPO_ROOT, 'core/tasks/longwake-agent.mjs')), false);

 function walkTsFiles(baseDir) {
  const out = [];
  for (const entry of readdirSync(baseDir, {withFileTypes: true})) {
   const full = join(baseDir, entry.name);
   if (entry.isDirectory()) out.push(...walkTsFiles(full));
   else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
 }

 for (const file of walkTsFiles(join(REPO_ROOT, 'core'))) {
  const src = readFileSync(file, 'utf8');
  assert.doesNotMatch(src, /longwake-agent\.mjs/, `Unexpected reference to longwake-agent.mjs in ${file}`);
  assert.doesNotMatch(src, /CRYO_NO_SERVICE/, `Unexpected reference to CRYO_NO_SERVICE in ${file}`);
 }

 const fsmOwnedFiles = [
  'core/tasks/start.ts',
  'core/tasks/lifecycle.ts',
  'core/tasks/runs.ts',
  'core/tasks/dispatch.ts',
  'core/broker/routes/lifecycle.ts',
  'core/broker/desk.ts',
  'core/api/tasks.ts',
  'core/harness-failover.ts',
 ];
 for (const rel of fsmOwnedFiles) {
  const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
  assert.doesNotMatch(src, /UPDATE\s+tasks\s+SET\s+status\s*=/i, `Direct status UPDATE should use transitionTask in ${rel}`);
 }
});

test('pause, resume and cancellation keep the precision timer and pending schedule in sync',t=>{
 const base=Date.parse('2027-01-01T00:00:00.000Z');
 const at=offset=>new Date(base+offset).toISOString();
 t.mock.timers.enable({apis:['Date','setTimeout'],now:base});
 try{
  db.exec("DELETE FROM tasks WHERE status='scheduled'");
  let wakes=0;
  armWakeTimer(()=>{wakes++;},{minDueDelayMs:5000});
  seedTask('clock-a','running');
  seedTask('clock-b','running');
  transitionTask('clock-a','scheduled',{set:{next_wake:at(-1)}});
  transitionTask('clock-b','scheduled',{set:{next_wake:at(250)}});
  assert.equal(activeWakeTimer().delayMs,250);
  t.mock.timers.tick(250);
  assert.equal(wakes,1);
  db.prepare("UPDATE tasks SET pending_schedule=? WHERE id='clock-a'").run('{"at":"later"}');
  const first={id:'clock-a',attempts:0,approved:now()};
  assert.equal(controlTask(first,'pause'),true);
  assert.equal(activeWakeTimer().nextWake,at(250));
  assert.equal(activeWakeTimer().delayMs,5000);
  assert.deepEqual({...db.prepare("SELECT next_wake,pending_schedule FROM tasks WHERE id='clock-a'").get()},
   {next_wake:null,pending_schedule:null});
  assert.equal(controlTask(first,'resume'),true);
  assert.equal(controlTask({...first,id:'clock-b'},'cancel'),true);
  assert.equal(activeWakeTimer(),null);
  stopWakeTimer();
  transitionTask('clock-a','scheduled',{set:{next_wake:at(500)}});
  assert.equal(activeWakeTimer(),null);
 }finally{stopWakeTimer();t.mock.timers.reset();}
});

test('a stale driver exit cannot delete another attempt’s token or block the new run',async()=>{
 const {driverExited}=await import('../core/tasks/runs.ts');
 seedTask('new-attempt','running',{attempts:2});
 const old={taskId:'new-attempt',attempt:1};
 running.set(old.taskId,old);
 db.prepare("INSERT INTO worker_tokens VALUES('latest-token','new-attempt','private',?)").run(Date.now()+60000);
 driverExited(old.taskId,'private',old,1,'exited');
 assert.equal(db.prepare("SELECT count(*) n FROM worker_tokens WHERE task_id='new-attempt'").get().n,1);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='new-attempt'").get().status,'running');
 await quiescent(()=>new Promise(resolve=>setImmediate(resolve)));
});
