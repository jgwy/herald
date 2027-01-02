import {actorForUserId} from './actor.ts';
import {IS_TEAM} from '../profile.mjs';
import {TEAM_SPACE} from '../team/threads.ts';
import {requireSpaceAccess} from './guard.ts';
import {db} from '../store.ts';
import {ownerPrivateSeat} from '../access/who.ts';

/** A worker token outlives the HTTP request and may span a scheduled wake.
 * Recheck the applicant's current account and space membership on each use. */
export function requireWebTaskAccess(task: any, origin: any) {
 const actor = origin.userId && actorForUserId(origin.userId);
 if (!actor || !task.approved || origin.isOwner || origin.webThread === 'main') {
  throw Object.assign(new Error('网页任务未获批准或账号权限已变更'), {statusCode: 403});
 }
 if (origin.sharedThread && (!IS_TEAM || !db.prepare(`SELECT 1 FROM web_threads WHERE id=? AND shared=1
  AND space_id=? AND space_id IN (SELECT id FROM spaces WHERE ${TEAM_SPACE})`).get(origin.webThread,task.space_id))) {
  throw Object.assign(new Error('共享对话已关闭'), {statusCode: 403});
 }
 return requireSpaceAccess({actor}, task.space_id, 'write');
}

/** Apply alongside the caller's existing space / CLI predicates. The two indexed
 * branches cover Web tasks and owner dashboard threads, including older rows. */
export function webHistoryFilter(task: any, column: 'id' | 'task_id') {
 const origin = JSON.parse(task?.origin || '{}');
 // Shared turns receive a bounded projection in buildPrompt. Raw history and
 // recall contain prompts, tool calls and traces that were never posted.
 if (origin.sharedThread) return {sql: '0', params: []};
 if (origin.platform === 'web') {
  const own = `space_id=? AND json_extract(origin,'$.platform')='web' AND json_extract(origin,'$.ownerAnswerId') IS NULL
    AND coalesce(json_extract(origin,'$.answeredByOwner'),0)=0
    AND coalesce(json_extract(origin,'$.sharedThread'),0)=0 AND json_extract(origin,'$.userId')=? AND coalesce(json_extract(origin,'$.webThread'),'')!='main'`;
  return {
   sql: column === 'id' ? own : `task_id IN (SELECT id FROM tasks WHERE ${own})`,
   params: [task.space_id, origin.userId],
  };
 }
 if (ownerPrivateSeat(task)) return {sql: column === 'id' ? "json_extract(origin,'$.connectionGrantId') IS NULL"
  : "task_id NOT IN (SELECT id FROM tasks WHERE json_extract(origin,'$.connectionGrantId') IS NOT NULL)", params: []};
 if (origin.teamAdmission && origin.isPrivate) {
  if (!origin.teamUserId) return {sql: '0', params: []};
  const own = `space_id=? AND json_extract(origin,'$.teamAdmission') IS NOT NULL AND json_extract(origin,'$.teamUserId')=? AND json_extract(origin,'$.isPrivate')=1
   AND json_extract(origin,'$.ownerAnswerId') IS NULL AND coalesce(json_extract(origin,'$.answeredByOwner'),0)=0`;
  return {sql: column === 'id' ? own : `task_id IN (SELECT id FROM tasks WHERE ${own})`, params:[task.space_id,origin.teamUserId]};
 }
 if (column === 'id') {
  return {sql: `NOT (json_extract(origin,'$.teamAdmission') IS NOT NULL AND coalesce(json_extract(origin,'$.isPrivate'),0)=1)
   AND json_extract(origin,'$.connectionGrantId') IS NULL AND json_extract(origin,'$.webThread') IS NULL AND coalesce(json_extract(origin,'$.platform'),'')!='web'
   AND json_extract(origin,'$.ownerAnswerId') IS NULL
   AND coalesce(json_extract(origin,'$.answeredByOwner'),0)=0`, params: []};
 }
 return {
  sql: `task_id NOT IN (
   SELECT id FROM tasks WHERE json_extract(origin,'$.webThread') IS NOT NULL
   UNION ALL SELECT id FROM tasks WHERE json_extract(origin,'$.connectionGrantId') IS NOT NULL
   UNION ALL SELECT id FROM tasks WHERE json_extract(origin,'$.platform')='web'
   UNION ALL SELECT id FROM tasks WHERE json_extract(origin,'$.teamAdmission') IS NOT NULL AND json_extract(origin,'$.isPrivate')=1
   UNION ALL SELECT id FROM tasks WHERE json_extract(origin,'$.ownerAnswerId') IS NOT NULL
   UNION ALL SELECT id FROM tasks WHERE json_extract(origin,'$.answeredByOwner')=1
  )`,
  params: [],
 };
}

export function webTaskVisible(task: any, taskId: string): boolean {
 const filter = webHistoryFilter(task, 'id');
 return !!db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${filter.sql}`).get(taskId, ...filter.params);
}
