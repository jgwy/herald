// For trusted host adapters only. Authenticate the transport and reconstruct the
// peer reference from the verified envelope on every request (including polls).
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {db, hash, now} from '../store.ts';
import {type Actor, requireRole, requireSpaceAccess} from '../auth/guard.ts';
import {refreshActor} from '../auth/actor.ts';
import {hookOrigin, isHookId} from '../access/who.ts';
import {taskOrigin} from '../access/authority.ts';
import {liveBinding, requireConnection, unavailable, type Binding, type ConnectionRef, type ConnectionGrant} from '../access/connections.ts';
import {t} from '../i18n/context.ts';
import {LOCALES} from '../i18n/shared.ts';
import {taskCreate, stopTask} from '../tasks/lifecycle.ts';

export type {ConnectionRef, ConnectionGrant};
const id = z.string().min(1).max(200).regex(/^[^\s\x00-\x1f]+$/);
const peer = {
 extension:z.string().refine(isHookId), connection:z.string().refine(isHookId),
 senderId:id, conversation:id,
};
const refSchema = z.strictObject({...peer,bindingId:z.uuid()});
const grantSchema = z.strictObject({...peer, spaceId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/)
 .refine(space=>space!=='guest' && space!=='shared'), expiresAt:z.number().int().positive(),
 mode:z.enum(['qa','work']).default('qa'), knowledge:z.enum(['none','shared']).default('none'),
 tools:z.array(id).max(32).default([])});
const requestSchema = z.strictObject({requestId:id, title:z.string().trim().min(1).max(200),
 prompt:z.string().trim().min(1).max(128000),locale:z.enum(LOCALES).optional(),replyLocale:z.enum(LOCALES).optional()});
export type ConnectionRequest = z.infer<typeof requestSchema>;

function invalid(): never {
 throw Object.assign(new Error(t('Invalid connection or request.', '连接或请求参数无效。')),
  {statusCode:400,code:'INVALID_CONNECTION'});
}

function bind(actor:Actor, input:ConnectionGrant): ConnectionRef {
 const req={actor:refreshActor(actor)};
 requireRole(req,['owner']);
 const grant=grantSchema.safeParse(input).data;
 if (!grant || grant.expiresAt<=Date.now()) invalid();
 requireSpaceAccess(req,grant.spaceId,'write');
 const ref={extension:grant.extension, connection:grant.connection, senderId:grant.senderId,
  conversation:grant.conversation, bindingId:randomUUID()};
 const policy:Binding={...grant, ...ref, issuer:req.actor.userId};
 db.prepare('INSERT INTO connection_bindings (id,policy,expires) VALUES (?,?,?)')
  .run(ref.bindingId,JSON.stringify(policy),grant.expiresAt);
 return ref;
}

async function submit(ref:ConnectionRef, request:ConnectionRequest):Promise<string> {
 const grant=liveBinding(refSchema.safeParse(ref).data ?? invalid());
 const input=requestSchema.safeParse(request).data ?? invalid();
 const key=hash(JSON.stringify([grant.bindingId,input.requestId]));
 const digest=hash(JSON.stringify([input.title,input.prompt,input.locale,input.replyLocale]));
 const previous=db.prepare("SELECT id,origin FROM tasks WHERE json_extract(origin,'$.connectionGrantId') IS NOT NULL AND json_extract(origin,'$.connectionRequest')=?").get(key);
 if (previous) {
  if (taskOrigin(previous).connectionDigest!==digest) throw Object.assign(
   new Error(t('The request ID has already been used for different content.', '该请求编号已用于其他内容。')),
   {statusCode:409,code:'CONNECTION_REQUEST_CONFLICT'});
  return String(previous.id);
 }
 const origin={...hookOrigin(grant.extension,{id:grant.senderId},input.requestId,grant.connection),
  connectionGrantId:grant.bindingId, conversation:grant.conversation, knowledge:grant.knowledge, connectionTools:grant.tools,
  locale:input.locale, replyLocale:input.replyLocale, connectionRequest:key, connectionDigest:digest, background:true, silent:true};
 // taskCreate inserts synchronously before publishing the event. The unique index also guards competing writers.
 return taskCreate(grant.spaceId,input.title,input.prompt,grant.mode,origin,true,'conn-'+grant.bindingId);
}

function get(ref:ConnectionRef, taskId:string) {
 const peer=refSchema.safeParse(ref).data ?? invalid();
 if (typeof taskId!=='string') invalid();
 const task=db.prepare('SELECT id,origin,space_id,mode,session_key,status,result,taint FROM tasks WHERE id=?').get(taskId);
 if (!task || taskOrigin(task).connectionGrantId!==peer.bindingId) unavailable();
 const grant=requireConnection(task);
 if (!grant || grant.extension!==peer.extension || grant.connection!==peer.connection ||
     grant.senderId!==peer.senderId || grant.conversation!==peer.conversation) unavailable();
 const labels:unknown=JSON.parse(String(task.taint || '[]'));
 if (!Array.isArray(labels) || labels.some(label=>label!=='shared' || grant.knowledge!=='shared')) unavailable();
 return {id:taskId,status:String(task.status),...(task.status==='complete'?{result:String(task.result)}:{})};
}

async function revoke(actor:Actor, bindingId:string):Promise<boolean> {
 const req={actor:refreshActor(actor)};
 requireRole(req,['owner']);
 if (!z.uuid().safeParse(bindingId).success) invalid();
 const row=db.prepare('SELECT policy FROM connection_bindings WHERE id=?').get(bindingId);
 if (!row) return false;
 requireSpaceAccess(req,JSON.parse(String(row.policy)).spaceId,'write');
 db.prepare('DELETE FROM connection_bindings WHERE id=?').run(bindingId);
 const cancelled=db.prepare(`UPDATE tasks SET status='cancelled',next_wake=NULL,pending_schedule=NULL,updated=?
  WHERE json_extract(origin,'$.connectionGrantId')=? AND status NOT IN ('complete','cancelled') RETURNING id`).all(now(),bindingId);
 await Promise.all(cancelled.map(task=>stopTask(String(task.id))));
 return true;
}

export const externalConnections=Object.freeze({bind,submit,get,revoke});
