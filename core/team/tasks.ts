// HTTP and the SDK share the exact same admission rules, projection and pagination.
import {z} from 'zod';
import {db} from '../store.ts';
import {refreshActor} from '../auth/actor.ts';
import {requireRole, requireSpaceAccess, taskVisibility, type Actor} from '../auth/guard.ts';
import {awaitingApproval, createDashboardTask} from '../api/web-task.ts';

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
// Shared projection and classification for the dashboard summary and searchable history.
export const TASK_FIELDS = `t.id,t.space_id,t.title,t.status,t.mode,t.executor,substr(t.result,1,300) result,t.error,t.created,t.updated,t.next_wake,
   t.attempts,t.approved,t.origin,t.taint,t.session_key,NULL usage`;
export const TASK_CATEGORY = `CASE WHEN t.mode='distill' THEN 'distill'
     WHEN json_extract(t.origin,'$.implicit') THEN CASE WHEN EXISTS(SELECT 1 FROM outbox o WHERE o.task_id=t.id) THEN 'notable' ELSE 'listen' END
     WHEN t.status='complete' AND NOT EXISTS(SELECT 1 FROM outbox o WHERE o.task_id=t.id)
      AND (trim(coalesce(t.result,''))='' OR trim(t.result) IN ('静默','[静默]','NO_REPLY') OR rtrim(t.result) LIKE '%[静默]' OR rtrim(t.result) LIKE '%NO_REPLY') THEN 'silent'
     ELSE 'task' END`;
const HISTORY_SIZE = 50;
const HISTORY_FILTERS = {
 all: '1',
 active: "t.status IN ('queued','scheduled','running')",
 owner: "t.status IN ('blocked','awaiting_approval')",
 complete: "t.status='complete'",
 stopped: "t.status IN ('paused','cancelled')",
};
const historyQuery = z.object({
 space: z.string().optional(),
 q: z.string().trim().max(150).optional(),
 kind: z.enum(['task','notable','listen','distill','silent']).default('task'),
 filter: z.enum(['all','active','owner','complete','stopped']).default('all'),
 before: z.string().optional(),
 id: z.string().optional(),
});


type HistoryRow = Record<string, unknown> & {
 id: string; space_id: string; title: string; status: string; mode: string;
 result: string; created: string; updated: string;
};

export function taskHistory(actor:Actor, input:unknown) {
 const visible = taskVisibility(actor, 't');
 const query = historyQuery.parse(input);
 const where = [visible.sql, HISTORY_FILTERS[query.filter]];
 const params = [...visible.params];
 if (query.space) {
  where.push('t.space_id=?');
  params.push(query.space);
 }
 if (query.before && query.id) {
  where.push('(t.created,t.id)<(?,?)');
  params.push(query.before, query.id);
 }
 if (query.q) {
  where.push('(instr(lower(t.title),lower(?))>0 OR instr(lower(t.id),lower(?))=1)');
  params.push(query.q, query.q);
 }
 where.push(`(${TASK_CATEGORY})=?`);
 const page = db.prepare(`SELECT ${TASK_FIELDS} FROM tasks t
  WHERE ${where.join(' AND ')}
  ORDER BY t.created DESC,t.id DESC LIMIT ?`).all(...params, query.kind, HISTORY_SIZE + 1) as HistoryRow[];
 return {
  tasks: page.slice(0, HISTORY_SIZE).map(t => ({...t, category: query.kind})),
  hasMore: page.length > HISTORY_SIZE,
 };
}

export async function submitWebTask(actor:Actor, input:unknown) {
 const p = z.object({
  spaceId: z.string(),
  title: z.string().trim().min(1).max(150),
  prompt: z.string().min(1).max(60000),
  mode: z.enum(['work', 'qa']).default('work'),
  silent: z.boolean().optional(),
 }).parse(input);
 if (!db.prepare("SELECT id FROM spaces WHERE id=? AND kind!='shared'").get(p.spaceId)) throw fail('请选择可执行的场景', 400);
 requireSpaceAccess({actor}, p.spaceId, 'write');
 const id = await createDashboardTask(actor, p.spaceId, p.title, p.prompt, p.mode, actor.isOwner && p.silent ? {silent: true} : {});
 return {id, awaitingApproval: awaitingApproval(id)};
}

export type TaskQuery = z.input<typeof historyQuery>;
export interface WebTaskRequest {spaceId: string; title: string; prompt: string; mode?: 'work' | 'qa'; silent?: boolean}
export interface TeamTaskSummary {
 id:string; spaceId:string; title:string; status:string; mode:string; resultPreview:string;
 created:string; updated:string; category:string;
}

/** For dashboard plugins. Requires the signed-in actor and intentionally omits raw
 * origin, executor settings, tool traces and prompts from the shared projection. */
export const teamTasks = Object.freeze({
 async submit(actor:Actor, request:WebTaskRequest) {
  const current=requireRole({actor:refreshActor(actor)},['owner','admin','member']);
  return submitWebTask(current,request);
 },
 list(actor:Actor, query:TaskQuery = {}) {
  const current=requireRole({actor:refreshActor(actor)},['owner','admin','member','guest']);
  const page=taskHistory(current,query);
  const tasks: TeamTaskSummary[] = page.tasks.map(row => ({
   id:row.id, spaceId:row.space_id, title:row.title, status:row.status, mode:row.mode,
   resultPreview:row.result, created:row.created, updated:row.updated, category:row.category,
  }));
  const last=tasks.at(-1);
  return {tasks, next:page.hasMore && last ? {before:last.created,id:last.id} : null};
 },
});
