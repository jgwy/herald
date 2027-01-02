import {t as tr} from '../../i18n/server.ts';
// Broker routes — Reading and writing what Herald knows: guides, the knowledge library, task history, memory, company context, skills.
import {readFileIn} from '../../container/files.ts';
import {db} from '../../store.ts';
import {guideIndex, readGuide, knowledge as readKnowledge, taskHistory} from '../../knowledge/library.ts';
import {companyContext} from '../../knowledge/company-context.ts';
import {kbWrite, kbDelete} from '../../knowledge/kb.ts';
import {skillCatalog, readSkill} from '../../knowledge/skills.ts';
import {attachmentsFor, taskRoots} from '../../container/files.ts';
import {writableScopes} from '../../access/index.ts';
import {can} from '../../access/index.ts';

import type {FastifyInstance} from 'fastify';
import {worker, tracked, trackedRecall} from '../context.ts';

export function knowledgeRoutes(broker: FastifyInstance) {
 broker.post('/guide',async(req:any)=>{const w=worker(req);return req.body?.id?readGuide(String(req.body.id),w.task):guideIndex(w.task);});
 broker.post('/knowledge/read',async(req:any)=>tracked(worker(req),readKnowledge,req.body));
 broker.post('/task-history',async(req:any)=>tracked(worker(req),taskHistory,req.body));
 broker.post('/recall',async(req:any)=>{const w=worker(req);return trackedRecall(w,req.body||{});});
 broker.post('/company-context',async(req:any)=>tracked(worker(req),companyContext,req.body));
 broker.post('/skills',async(req:any)=>{const {task}=worker(req);return req.body?.name?readSkill(String(req.body.name),task):skillCatalog(task);});
 broker.post('/knowledge',async(req:any,reply)=>{const w=worker(req);{const why=can(w.task,'knowledge.write');if(why)return reply.code(403).send({error:why});}const p=req.body||{};
  const allowed=writableScopes(w.task);
  if(p.delete===true){
   if(!p.id)return reply.code(400).send({error:tr("An ID is required to delete a document.", "删除需要 id")});
   const why=can(w.task,'knowledge.delete');
   if(why)return reply.code(403).send({error:why});
   kbDelete(String(p.id),allowed);
   return {deleted:p.id};
  }
  const old:any=p.id?db.prepare('SELECT space_id FROM documents WHERE id=?').get(String(p.id)):null;const o=JSON.parse(w.task.origin||'{}');const companyHome=w.space_id==='private'&&!o.isPrivate&&o.configSpace&&allowed.includes(o.configSpace)?o.configSpace:null;
  const scope=String(p.scope||(p.shared===true?'shared':old?.space_id||(w.space_id==='private'?(companyHome||'private'):w.space_id)));
  if(!allowed.includes(scope))return reply.code(403).send({error:tr("Data read by this task cannot be written to {scope}. Allowed: {second}", "本任务读过的资料不允许写入 {scope}；可写：{second}", {scope, second: allowed.join('、')})});
  if(p.body!==undefined&&typeof p.body!=='string'||p.append!==undefined&&typeof p.append!=='string')return reply.code(400).send({error:tr("Invalid document format.", "资料格式错误")});
  let files:any[]=[];try{files=attachmentsFor(w.task,p.files).map(f=>({...f,data:readFileIn(taskRoots(w.task),f.path)}));}catch(e:any){return reply.code(400).send({error:e.message});}
  try{return kbWrite({scope,id:p.id?String(p.id):undefined,path:p.path?String(p.path):undefined,move:p.move?String(p.move):undefined,title:p.title?String(p.title).slice(0,150):undefined,summary:p.summary!==undefined?String(p.summary).slice(0,300):undefined,tags:p.tags,body:p.body,append:p.append,source:String(p.source||`任务 ${w.task_id}`).slice(0,2000),files},w.task.mode==='distill'?tr("Organized by Herald", "Herald 整理"):'Herald',w.task_id);}catch(e:any){return reply.code(e.statusCode||400).send({error:e.message});}});
}
