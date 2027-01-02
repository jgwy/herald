import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {refreshActor} from '../auth/actor.ts';
import {requireRole, requireSpaceAccess, taskVisibility, type Actor} from '../auth/guard.ts';
import {db,seal,unseal} from '../store.ts';
import {FACT_WINDOW,noteOwnerFeedback} from '../db/task-facts.ts';
import type {TaskEvent,TaskStatus} from '../extension-types.ts';
import {systemMessage} from '../i18n/errors.ts';
import {t} from '../i18n/context.ts';

/** Only recorded operations and broker reads are observable. Missing evidence is unknown. */
export type TaskFact = {
 id:string; taskId:string; spaceId:string; ts:string; status:TaskStatus;
 type:TaskEvent['type'] | 'operation.finished' | 'skill.read' | 'task.feedback';
 tool:string|null; outcome:'done'|'failed'|'unknown'|null;
 skill:string|null; revision:string|null; feedback:'up'|'down'|null;
};
export type TaskEventQuery = {spaceId:string; after?:string; limit?:number};
export type TaskEventPage = {items:TaskFact[]; cursor:string; hasMore:boolean};

const id = z.string().min(1).max(160).regex(/^[^\s\0]+$/);
const query = z.object({spaceId:id, after:z.string().max(2048).regex(/^[A-Za-z0-9_-]+$/).optional(),limit:z.number().int().min(1).max(200).default(50)});
const vote = z.object({spaceId:id, taskId:id, feedback:z.enum(['up','down'])});
const fail = (statusCode:number,code:string,message:string) => Object.assign(new Error(message),{statusCode,code});
const invalid = () => fail(400,'INVALID_EVENT_QUERY',t('Invalid task event parameters.','任务事件参数无效。'));

function access(actor:Actor,spaceId:string,write=false) {
 try {
  const live = requireRole({actor:refreshActor(actor)},write ? ['owner'] : ['owner','admin','member','guest']);
  return requireSpaceAccess({actor:live},spaceId,write?'write':'read');
 } catch (err:any) {
  if (err.statusCode) throw fail(err.statusCode,'EVENT_ACCESS_DENIED',systemMessage(err.message));
  throw err;
 }
}

function decode(after:string,userId:string,spaceId:string):number {
 try {
  const bytes=Buffer.from(after,'base64url');
  if (bytes.toString('base64url')!==after) throw invalid();
  const token=unseal(bytes.toString('base64'));
  if (token.kind==='task-events-v1' && token.userId===userId && token.spaceId===spaceId &&
      Number.isSafeInteger(token.position) && token.position>=0) return token.position;
 } catch { /* malformed, expired key or unrelated ciphertext */ }
 throw invalid();
}

// The queries below have fixed SQL shapes by role and workspace count (one).
// Reuse only the compiled statements. Bind all actor, space and cursor values afresh.
const statements=new Map<string,ReturnType<typeof db.prepare>>();
function statement(sql:string) {
 let stmt=statements.get(sql);
 if (!stmt) {
  stmt=db.prepare(sql);
  statements.set(sql,stmt);
 }
 return stmt;
}

function requireCommitted() {
 // An extension can be called synchronously by the writer before it commits.
 // Never hand out a checkpoint for a transition that could still roll back.
 if (db.isTransaction) {
  throw fail(409,'EVENT_TRANSACTION_OPEN',t('Read task events after the transaction commits.','请在事务提交后读取任务事件。'));
 }
}

function checkpoint(userId:string,spaceId:string,position:number) {
 return Buffer.from(seal({kind:'task-events-v1',userId,spaceId,position}),'base64').toString('base64url');
}

export type TaskActivity = {spaceId:string; running:number; queued:number; cursor:string};
const activityQuery=z.strictObject({spaceId:id});

/** Snapshot and cursor from one SQLite statement, including when no tasks are visible. */
function activity(actor:Actor,input:{spaceId:string}):TaskActivity {
 const parsed=activityQuery.safeParse(input);
 if (!parsed.success) throw invalid();
 const {spaceId}=parsed.data;
 const live=access(actor,spaceId);
 requireCommitted();
 const visible=taskVisibility(live,'t',spaceId);
 const row=statement(`SELECT
  (SELECT seq FROM task_fact_heads WHERE space_id=?) AS position,
  COUNT(*) FILTER(WHERE t.status='running') AS running,
  COUNT(*) FILTER(WHERE t.status='queued') AS queued
  FROM tasks t WHERE t.space_id=? AND t.status IN ('running','queued') AND (${visible.sql})`)
  .get(spaceId,spaceId,...visible.params)!;
 return {spaceId,running:Number(row.running),queued:Number(row.queued),
  cursor:checkpoint(live.userId,spaceId,Number(row.position??0))};
}

type Position = {userId:string;offset:number};

function poll(actor:Actor,{spaceId,after,limit}:z.output<typeof query>,previous?:Position) {
 const live=access(actor,spaceId);
 requireCommitted();
 const {userId}=live;
 if (previous && previous.userId!==userId) throw invalid();
 const head=Number(statement('SELECT seq FROM task_fact_heads WHERE space_id=?').get(spaceId)?.seq || 0);
 const floor=Math.max(0,head-FACT_WINDOW);
 const start=previous?.offset ?? (after ? decode(after,userId,spaceId) : floor);
 if (start<floor || start>head) {
  throw fail(410,'EVENT_CURSOR_EXPIRED',t('Reload task state and restart the event stream.','请重新读取任务状态并重启事件订阅。'));
 }
 if (head===start) return {items:[],hasMore:false,position:{userId,offset:head}};
 const visible=taskVisibility(live,'t',spaceId);
 const source=statement(`SELECT f.id,f.seq,f.task_id taskId,f.space_id spaceId,f.ts,f.status,f.type,
   f.tool,f.outcome,f.skill,f.revision,f.feedback
  FROM task_facts f JOIN tasks t ON t.id=f.task_id AND t.space_id=f.space_id
  WHERE f.space_id=? AND f.seq>? AND f.seq<=? AND (${visible.sql})
   ${live.isOwner?'':"AND f.feedback IS NULL AND f.outcome IS NULL AND f.skill IS NULL"}
  ORDER BY f.seq`);
 // Read one lookahead row and close the iterator. Keeping the page boundary
 // out of the SQL lets SQLite reuse the same ordered plan for every page size.
 const items:TaskFact[]=[];
 let offset=start;
 for (const row of source.iterate(spaceId,start,head,...visible.params)) {
  if (items.length===limit) return {items,hasMore:true,position:{userId,offset}};
  const {seq,...fact}=row as TaskFact & {seq:number};
  offset=seq;
  items.push(fact);
 }
 return {items,hasMore:false,position:{userId,offset:head}};
}

/** Always issue a fresh opaque cursor, so equality cannot reveal an invisible event. */
function page(spaceId:string,{items,hasMore,position}:ReturnType<typeof poll>):TaskEventPage {
 return {items,hasMore,cursor:checkpoint(position.userId,spaceId,position.offset)};
}

function read(actor:Actor,input:TaskEventQuery):TaskEventPage {
 const parsed=query.safeParse(input);
 if (!parsed.success) throw invalid();
 return page(parsed.data.spaceId,poll(actor,parsed.data));
}

/** Never issue a cursor for a page the subscriber did not receive. */
async function* follow(actor:Actor,input:TaskEventQuery,signal:AbortSignal):AsyncGenerator<TaskEventPage> {
 if (signal.aborted) return;
 const parsed=query.safeParse(input);
 if (!parsed.success) throw invalid();
 let position:Position|undefined;
 while (!signal.aborted) {
  const result=poll(actor,parsed.data,position);
  if (result.items.length) yield page(parsed.data.spaceId,result);
  position=result.position;
  if (!result.hasMore && !signal.aborted) {
   try { await delay(1000,undefined,{signal}); }
   catch (error) { if (!signal.aborted) throw error; }
  }
 }
}

/** Call only on explicit owner input, never as a model tool or completion inference. */
function feedback(actor:Actor,input:{spaceId:string;taskId:string;feedback:'up'|'down'}) {
 const parsed=vote.safeParse(input);
 if (!parsed.success) throw invalid();
 const {spaceId,taskId,feedback}=parsed.data;
 access(actor,spaceId,true);
 const changed=noteOwnerFeedback(taskId,spaceId,feedback);
 if (!changed && !db.prepare("SELECT 1 FROM tasks WHERE id=? AND space_id=? AND status='complete'").get(taskId,spaceId)) {
  throw fail(404,'COMPLETED_TASK_MISSING',t('Completed task not found.','未找到已完成的任务。'));
 }
 return {changed:!!changed};
}

export const taskEvents=Object.freeze({activity,read,follow,feedback});
