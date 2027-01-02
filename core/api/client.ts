// Authenticated application API. Keep host coordinates, raw origins and internal
// session keys out of portable responses. Use the same services as extensions.
import type {FastifyInstance, FastifyRequest} from 'fastify';
import {z} from 'zod';
import {readableSpaces, requireRole, taskVisibility, writableSpaces} from '../auth/guard.ts';
import {getLocale, t} from '../i18n/context.ts';
import {decisions, type DecisionInput, type DecisionRef} from '../sdk/decisions.ts';
import {taskEvents} from '../sdk/task-events.ts';
import {db} from '../store.ts';
import {teamTasks, type TaskQuery, type WebTaskRequest} from '../team/tasks.ts';
import {HERALD_VERSION, FORMAT_VERSIONS, SDK_FEATURES} from '../version.ts';
import {taskAction} from './tasks.ts';
import {webChat} from './chat/service.ts';

const actor = (req:FastifyRequest) => requireRole(req,['owner','admin','member','guest']);
const limit = z.coerce.number().int().positive().max(100).optional();
const events = z.strictObject({spaceId:z.string().min(1),after:z.string().optional(),limit});
const before = z.preprocess((value)=>{
 if (typeof value==='string') {
  try {return JSON.parse(value);} catch {return null;}
 }
 return null;
},z.strictObject({created:z.string(),id:z.string(),kind:z.enum(['task','operation','question'])}));
const page = z.strictObject({spaceId:z.string().optional(),limit,before:before.optional()});
const message = z.strictObject({text:z.string().trim().min(1),mode:z.enum(['qa','work']).optional(),
 spaceId:z.string().optional(),newSession:z.boolean().optional(),silent:z.boolean().optional()});

export function clientRoutes(app:FastifyInstance) {
 app.get('/api/v1/session',async req=>{
  const user=actor(req);
  return {apiVersion:1,version:HERALD_VERSION,formats:FORMAT_VERSIONS,features:SDK_FEATURES,locale:getLocale(),
   user:{id:user.userId,displayName:user.displayName,role:user.role,replyLocale:user.replyLocale??null},
   readableSpaces:readableSpaces(user),writableSpaces:writableSpaces(user)};
 });
 app.get('/api/v1/tasks',async req=>teamTasks.list(actor(req),req.query as TaskQuery));
 app.post('/api/v1/tasks',async req=>teamTasks.submit(actor(req),req.body as WebTaskRequest));
 app.get<{Params:{id:string}}>('/api/v1/tasks/:id',async(req,reply)=>{
  const visible=taskVisibility(actor(req),'t');
  const task=db.prepare(`SELECT id,space_id AS spaceId,title,status,mode,created,updated,
   substr(result,1,300) AS resultPreview FROM tasks t WHERE id=? AND (${visible.sql})`).get(req.params.id,...visible.params);
  if (!task) return reply.code(404).send({code:'TASK_NOT_FOUND',error:t('Task not found.','任务不存在。')});
  return task;
 });
 app.post<{Params:{id:string}}>('/api/v1/tasks/:id/actions',async(req,reply)=>{
  actor(req);
  const {action}=z.strictObject({action:z.enum(['cancel','pause','resume'])}).parse(req.body);
  return taskAction(req,reply,req.params.id,action);
 });
 app.get('/api/v1/threads',async req=>{
  const {threads,sharedSpaces}=webChat.listThreads(actor(req));
  return {sharedSpaces,threads:threads.map(({id,title,spaceId,shared,pinned,isMain,canWrite,canManage,replyLocale,updated,preview})=>
   ({id,title,spaceId,shared,pinned,isMain,canWrite,canManage,replyLocale,updated,preview}))};
 });
 app.post('/api/v1/threads',async req=>{
  const {id,spaceId,shared,title,created}=webChat.createThread(actor(req),req.body as Parameters<typeof webChat.createThread>[1]);
  return {id,spaceId,shared,title,created};
 });
 const path='/api/v1/threads/:id/messages';
 app.get<{Params:{id:string}}>(path,async req=>{
  const {limit}=z.strictObject({limit:z.coerce.number().int().min(10).max(120).optional()}).parse(req.query);
  const {threadId,messages}=webChat.messages(actor(req),req.params.id,limit);
  return {threadId,messages:messages.map(({id,taskId,status,userText,assistantText,created,updated})=>
   ({id,taskId,status,userText,assistantText,created,updated}))};
 });
 app.post<{Params:{id:string}}>(path,async req=>{
  const {taskId,threadId,spaceId,coalesced,awaitingApproval}=await webChat.sendMessage(actor(req),req.params.id,message.parse(req.body));
  return {taskId,threadId,spaceId,coalesced,awaitingApproval};
 });
 app.get('/api/v1/decisions',async req=>{
  const result=decisions.list(actor(req),page.parse(req.query));
  return {items:result.items,next:result.next?JSON.stringify(result.next):null};
 });
 app.get<{Params:DecisionRef}>('/api/v1/decisions/:kind/:id',async req=>decisions.get(actor(req),req.params));
 app.post('/api/v1/decisions',async req=>decisions.submit(actor(req),req.body as DecisionInput));
 app.get('/api/v1/activity',async(req,reply)=>{
  const input=events.pick({spaceId:true}).parse(req.query);
  try { return taskEvents.activity(actor(req),input); }
  catch(err:any) {
   if (err.code!=='EVENT_ACCESS_DENIED') throw err;
   return reply.code(err.statusCode).send({code:err.code,error:err.message});
  }
 });
 app.get('/api/v1/events',async(req,reply)=>{
  try {return taskEvents.read(actor(req),events.parse(req.query));}
  catch (err:any) {
   if (!['INVALID_EVENT_QUERY','EVENT_ACCESS_DENIED','EVENT_CURSOR_EXPIRED'].includes(err.code)) throw err;
   return reply.code(err.statusCode).send({code:err.code,error:err.message});
  }
 });
}
