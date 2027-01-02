// A verified provider callback may wake exactly one blocked attempt. The
// extension owns authentication, consent, token storage and identity mapping.
import {randomBytes} from 'node:crypto';
import {db, credential, event, hash, now} from '../store.ts';
import type {Worker} from '../extension-types.ts';
import {fail} from '../extension-loader.ts';
import {ownerSpoke, taskOrigin} from '../access/authority.ts';
import {reverifyTask} from '../access/policy-engine.ts';
import {teamContext} from '../team/context.ts';
import {kick} from '../tasks/dispatch.ts';
import {stopTask} from '../tasks/lifecycle.ts';
import {actorForUserId, refreshActor} from './actor.ts';
import {requireRole, requireSpaceAccess, type Actor} from './guard.ts';

export type TaskAuthorizationWait = Readonly<{
 state: string; provider: string; taskId: string; attempt: number;
 userId: string; spaceId: string; expiresAt: number;
}>;

const invalid = () => fail('授权请求已失效，请从原任务重新发起', 409);
const waiting = '等待发起人完成外部授权';

function checkAccess(task: any, actor?: Actor) {
 const origin = taskOrigin(task);
 const team = teamContext(task);
 if (!task.approved || !team.userId || !['web', 'dashboard', 'chat'].includes(team.source)) {
  throw fail('需要已批准且有明确发起账号的任务', 403);
 }
 const user = actor ? refreshActor(actor) : actorForUserId(team.userId);
 if (!user || user.userId !== team.userId || (ownerSpoke(task) && !user.isOwner)) {
  throw fail('仅原任务发起人可完成授权', 403);
 }
 requireRole({actor: user}, ['owner', 'admin', 'member']);
 requireSpaceAccess({actor: user}, task.space_id, 'write');
 if (team.source === 'chat' && !origin.teamAdmission && !origin.teamUserId) {
  const bot = credential(origin.configSpace || task.space_id, origin.platform);
  if (!bot?.enabled || bot.appId !== origin.appId || !!origin.isOwner !== (bot.ownerId === origin.senderId)) {
   throw fail('渠道或发起人身份已变更', 403);
  }
 }
 // Never interrupt a recorded write or replay one with an unknown outcome.
 if (db.prepare("SELECT 1 FROM operations WHERE task_id=? AND status IN ('pending','unknown','awaiting_approval')").get(task.id)) {
  throw fail('请先确认正在进行的外部操作', 409);
 }
 return team.userId;
}

/** Call from the broker before starting any external write. Keep state on
 * the authenticated handoff path only. The worker loses access immediately. */
function wait(worker: Worker, provider: string, ttlMs = 10 * 60_000): TaskAuthorizationWait {
 if (typeof provider !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(provider)
  || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3600_000) throw fail('授权提供方或有效期无效');
 if (db.isTransaction || !worker?.token || !worker.task?.attempts) throw invalid();
 const state = randomBytes(32).toString('base64url');
 const expiresAt = Date.now() + ttlMs;
 const {task_id: taskId, space_id: spaceId, task: {attempts: attempt}} = worker;
 let userId: string;
 db.exec('BEGIN IMMEDIATE');
 try {
  const verified = reverifyTask(
   {
    token: worker.token,
    taskId,
    expectedSpaceId: spaceId,
    expectedAttempts: attempt,
    requireRunning: true,
   },
   {conflictStatus: 409, tokenStatus: 409, checkPrivateOrigin: 'chat'},
  );
  userId = checkAccess(verified.task);
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=?").run(waiting, now(), taskId);
  db.prepare('INSERT INTO private_task_authorizations(task_id,state_hash,provider,user_id,attempt,expires) VALUES(?,?,?,?,?,?)')
   .run(taskId, hash(state), provider, userId, attempt, expiresAt);
  db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(taskId);
  db.exec('COMMIT');
 } catch (error) {
  db.exec('ROLLBACK');
  throw error;
 }
 // Existing scheduler ownership of a draining attempt prevents concurrent restart.
 void stopTask(taskId).catch(() => event('error', '无法停止等待授权的执行器', spaceId, taskId));
 event('task', waiting, spaceId, taskId);
 return Object.freeze({state, provider, userId, spaceId, taskId, attempt, expiresAt});
}

/** Only call after authenticating the provider callback and matching its
 * subject to the current local actor. A callback never approves a task. */
function finish(actor: Actor, provider: string, state: string, granted: boolean) {
 if (db.isTransaction || !actor?.userId || typeof provider !== 'string' || typeof state !== 'string'
  || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw invalid();
 const digest = hash(state);
 const task = db.prepare(`SELECT t.* FROM private_task_authorizations a JOIN tasks t ON t.id=a.task_id
  WHERE a.state_hash=? AND a.provider=? AND a.user_id=? AND a.attempt=t.attempts
  AND a.expires>? AND t.status='blocked'`).get(digest, provider, actor.userId, Date.now());
 if (!task) throw invalid();
 const verified = reverifyTask(
  {
   taskId: String(task.id),
   expectedSpaceId: String(task.space_id),
   expectedAttempts: Number(task.attempts),
   requireRunning: false,
  },
  {allowedStatuses: ['blocked'], conflictStatus: 409, checkPrivateOrigin: 'chat'},
 );
 checkAccess(verified.task, actor);
 // The update and the trigger that consumes the wait are one SQLite statement.
 const declined = '外部授权已拒绝，请重新发起';
 const moved = db.prepare(`UPDATE tasks SET status=?,error=?,updated=?
  WHERE id=? AND status='blocked' AND attempts=? AND EXISTS
   (SELECT 1 FROM private_task_authorizations WHERE task_id=tasks.id AND state_hash=? AND expires>?)`)
  .run(granted ? 'queued' : 'blocked', granted ? '' : declined, now(), task.id, task.attempts, digest, Date.now());
 if (!moved.changes) throw invalid();
 const taskId = String(task.id);
 event('task', granted ? '外部授权完成，原任务已重新排队' : declined, String(task.space_id), taskId);
 if (granted) kick();
 return {taskId};
}

export function expireTaskAuthorizations(at: number) {
 // A status change drops the wait in the same write. Drive the sweep from
 // outstanding waits, avoiding a scan of all historical blocked tasks.
 const expired = db.prepare(`UPDATE tasks SET error='外部授权已过期，请重新发起',updated=?
  WHERE id IN (SELECT task_id FROM private_task_authorizations WHERE expires<=?)
  RETURNING id,space_id`).all(now(), at);
 for (const row of expired) event('task', '外部授权已过期', String(row.space_id), String(row.id));
}

export const taskAuthorization = Object.freeze({
 wait,
 /** Consume a verified grant and requeue the original task without changing authority. */
 resume: (actor: Actor, provider: string, state: string) => finish(actor, provider, state, true),
 /** Consume an explicit refusal while keeping the task blocked. */
 decline: (actor: Actor, provider: string, state: string) => finish(actor, provider, state, false),
});
