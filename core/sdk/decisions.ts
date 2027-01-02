// Owner-facing requests, exact operations and questions retain their respective decision paths.
import {z} from 'zod';
import {db, hash, now} from '../store.ts';
import {refreshActor} from '../auth/actor.ts';
import {requireRole, writableSpaces, type Actor} from '../auth/guard.ts';
import {approvalCutoff, decideApproval} from '../access/approvals.ts';
import {decide} from '../conversation/owner-commands.ts';
import {recordAnswer} from '../broker/inbox.ts';
import {systemMessage} from '../i18n/errors.ts';
import {t} from '../i18n/server.ts';

const id = z.string().min(1).max(160).regex(/^[^\s\0]+$/);
const kind = z.enum(['task','operation','question']);
// A list item can be passed directly to get. Reload details from only its kind and ID.
const ref = z.object({kind,id});
const query = z.object({
 spaceId: id.optional(),
 limit: z.number().int().min(1).max(100).optional(),
 before: ref.extend({created:z.string().datetime()}).strict().optional(),
}).strict();
const requestId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const input = z.union([
 z.object({kind:z.enum(['task','operation']),id,requestId,action:z.enum(['approve','reject'])}).strict(),
 z.object({kind:z.literal('question'),id,requestId,action:z.literal('answer'),answer:z.string().trim().min(1).max(10000)}).strict(),
]);

export type DecisionRef = z.infer<typeof ref>;
export type DecisionQuery = z.infer<typeof query>;
export type DecisionInput = z.infer<typeof input>;
type DecisionSummary = DecisionRef & {
 taskId: string; spaceId: string; title: string; created: string;
 /** A preview on list pages. Use get for the full stored request. */
 summary: string; tool: string | null;
};
export type DecisionItem = DecisionSummary & {
 /** Available on question details when the sender supplied text options. */
 options?: string[];
};
export type DecisionReceipt = DecisionRef & {
 actorId: string; taskId: string; requestId: string; action: DecisionInput['action']; decidedAt: string;
};

const fail = (statusCode:number,message:string) => Object.assign(new Error(message),{statusCode});
function parse<T>(schema:z.ZodType<T>,value:unknown):T {
 const result = schema.safeParse(value);
 if (!result.success) throw fail(400,t('Invalid decision parameters.','待办参数无效'));
 return result.data;
}

function scope(actor:Actor) {
 try {
  const live = requireRole({actor:refreshActor(actor)},['owner']);
  return {actorId:live.userId,spaces:writableSpaces(live)};
 } catch (err:any) {
  if (err.statusCode) throw fail(err.statusCode,systemMessage(err.message));
  throw err;
 }
}

// Restrict the union to open items. A task expires from its first approval notice,
// falling back to its creation time if it has not been announced.
// Keep open questions as the outer loop so listing one workspace does not scan
// every completed task in that workspace before checking for a pending question.
const pending = `
 SELECT 'task' kind,t.id,t.id taskId,t.space_id spaceId,t.title,t.created,t.prompt summary,NULL tool
 FROM tasks t WHERE t.status='awaiting_approval'
 AND COALESCE((SELECT MIN(o.created) FROM outbox o WHERE o.task_id=t.id AND o.kind='approval'),t.created)>$cutoff
 UNION ALL
 SELECT 'operation',a.id,t.id,t.space_id,t.title,a.created,a.summary,a.tool
 FROM op_approvals a JOIN tasks t ON t.id=a.task_id
 WHERE a.status='pending' AND a.created>$cutoff AND t.status NOT IN ('paused','cancelled')
 UNION ALL
 SELECT 'question',q.id,t.id,t.space_id,t.title,q.created,
  CASE WHEN json_valid(q.body) THEN CASE
   WHEN json_type(q.body)='text' THEN json_extract(q.body,'$')
   WHEN json_type(q.body,'$.question')='text' THEN json_extract(q.body,'$.question')
   WHEN json_type(q.body,'$.text')='text' THEN json_extract(q.body,'$.text')
   ELSE q.body END ELSE q.body END,NULL
 FROM questions q CROSS JOIN tasks t ON t.id=q.task_id WHERE q.answer IS NULL AND t.status!='cancelled'
`;

function list(actor:Actor,options:DecisionQuery={}) {
 const {spaces} = scope(actor);
 const {spaceId,limit=40,before} = parse(query,options);
 if (spaceId && !spaces.includes(spaceId)) throw fail(403,t('No access to this workspace.','无权访问该工作空间'));
 const rows = db.prepare(`SELECT kind,id,taskId,spaceId,title,created,substr(summary,1,600) summary,tool
  FROM (${pending}) WHERE spaceId IN (SELECT value FROM json_each($spaces))
  ${before?'AND (created,kind,id)<($created,$kind,$id)':''}
  ORDER BY created DESC,kind DESC,id DESC LIMIT $size`).all({
   cutoff:approvalCutoff(), spaces:JSON.stringify(spaceId?[spaceId]:spaces), size:limit+1, ...before,
  }) as DecisionSummary[];
 const items = rows.slice(0,limit);
 const last = items.at(-1);
 return {items,next:last && rows.length>limit ? {created:last.created,kind:last.kind,id:last.id} : null};
}

function find(spaces:string[],target:DecisionRef):DecisionItem | undefined {
 return db.prepare(`SELECT * FROM (${pending}) WHERE kind=$kind AND id=$id
  AND spaceId IN (SELECT value FROM json_each($spaces))`).get({
   cutoff:approvalCutoff(),spaces:JSON.stringify(spaces),kind:target.kind,id:target.id,
  }) as DecisionSummary | undefined;
}

function get(actor:Actor,target:DecisionRef):DecisionItem {
 const item = find(scope(actor).spaces,parse(ref,target));
 if (!item) throw fail(404,t('Pending item not found.','未找到待办事项'));
 if (item.kind==='question') {
  const row=db.prepare("SELECT json_extract(body,'$.options') AS options FROM questions WHERE id=? AND json_valid(body) AND json_type(body,'$.options')='array'").get(item.id);
  if (row?.options) {
   const options=JSON.parse(String(row.options));
   if (options.every((value:unknown)=>typeof value==='string')) item.options=options;
  }
 }
 return item;
}

// Store the receipt in the same transaction as the decision. A later retry must
// reauthorize the owner even if the approved operation has already been consumed.
function submit(actor:Actor,value:DecisionInput):DecisionReceipt {
 const {actorId,spaces} = scope(actor);
 const data = parse(input,value);
 const {kind,id,requestId,action} = data;
 const digest = hash(JSON.stringify(data));
 db.exec('SAVEPOINT submit_decision');
 try {
  const saved = db.prepare(`SELECT r.task_id,r.decided,r.input_hash,t.space_id FROM decision_receipts r
   JOIN tasks t ON t.id=r.task_id WHERE r.actor_id=? AND r.request_id=?`).get(actorId,requestId);
  let taskId:string, decidedAt:string;
  if (saved) {
   if (!spaces.includes(String(saved.space_id))) throw fail(403,t('No access to this workspace.','无权访问该工作空间'));
   if (saved.input_hash!==digest) throw fail(409,t('This request ID was used for another decision.','该请求编号已用于另一项决定'));
   taskId = String(saved.task_id);
   decidedAt = String(saved.decided);
  } else {
   const item = find(spaces,data);
   if (!item) throw fail(409,t('This item is no longer available. Refresh your pending items.','此待办已失效，请刷新列表'));
   taskId = item.taskId;
   decidedAt = now();
   db.prepare(`INSERT INTO decision_receipts(actor_id,request_id,task_id,kind,target_id,action,input_hash,decided)
    VALUES(?,?,?,?,?,?,?,?)`).run(actorId,requestId,taskId,kind,id,action,digest,decidedAt);
   if (kind==='task') {
    const task = db.prepare('SELECT id,space_id,origin FROM tasks WHERE id=?').get(id);
    decide(task,action==='approve',actorId);
   } else if (data.kind==='question') {
    recordAnswer({id,task_id:taskId},data.answer);
   } else {
    decideApproval(id,action==='approve');
   }
  }
  db.exec('RELEASE submit_decision');
  return {actorId,requestId,taskId,kind,id,action,decidedAt};
 } catch (err) {
  db.exec('ROLLBACK TO submit_decision; RELEASE submit_decision');
  throw err;
 }
}

export const decisions = Object.freeze({list,get,submit});
