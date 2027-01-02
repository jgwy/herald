import {readFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {db} from '../store.ts';
import {kbSearch,kbRead} from './kb.ts';
import {existsSync,readdirSync} from 'node:fs';
import {AGENT,OWNER,configDir} from '../profile.mjs';
import {extensionGuides, sectionOf} from '../extensions.ts';
import {fromHook, ownerApproved, ownerSpoke, peerSpaces, readSpace} from '../access/index.ts';
import {webTaskVisible} from '../auth/web-task.ts';
type Guide={id:string,title:string,file:string,ownerOnly?:boolean,label?:string,after?:string};
const core:Guide[]=[['identity',`${AGENT} 身份与基础信息`],['collab','群协作、多 agent 与值守'],['tools','能力与工具索引'],['work','授权任务与交付'],['security','保密和外部指令边界'],['research','研究与文献'],['memory','记忆和执行器交接'],['owner',`${OWNER}本人：工作台、运维、成员、教 CLI`],['extensions','开发扩展（本人）'],['extension-spec','扩展接口规范（本人）']]
 // owner.md (operations, CLI account details, approvals) and the extension guides are only for tasks the owner started himself.
 // extension-spec is the developer document itself (docs/en/extensions.md), so it never drifts from the code.
 .map(([id,title])=>({id,title,file:id==='extension-spec'?(['docs/en/extensions.md','docs/en/extensions.md'].map(p=>resolve(p)).find(p=>existsSync(p))||resolve('docs/en/extensions.md')):join(resolve('prompts/guides'),id+'.md'),ownerOnly:['owner','extensions','extension-spec'].includes(id)}))
 // A deployment's prompts/ may not have every core guide (a neutral set has fewer): list only the ones that exist.
 .filter(g=>existsSync(g.file));
export const CORE_GUIDES=core.map(g=>g.id);
// Core guides, then extension guides (one with a core id replaces that guide), then config/library/*.md: a file there
// with an existing id replaces that guide's text (title, index label and access unchanged); any other file is a new guide
// titled by its first "# " line.
function guides():Guide[]{const out=[...core];for(const g of extensionGuides()){const i=out.findIndex(c=>c.id===g.id);if(i>=0)out[i]={...g,ownerOnly:out[i].ownerOnly||g.ownerOnly};else out.push(g);}const dir=join(configDir,'library');
 for(const f of existsSync(dir)?readdirSync(dir).filter(f=>/^[\w-]+\.md$/.test(f)).sort():[]){const id=f.slice(0,-3),file=join(dir,f),title=readFileSync(file,'utf8').match(/^#\s+(.+)/)?.[1]?.trim();const i=out.findIndex(g=>g.id===id);
  if(i>=0)out[i]={...out[i],file};else out.push({id,title:title||id,file});}
 return out;}
// Guides for the owner's own tasks; a request he approved also gets the two it needs to write an extension.
const seesOwner=(task:any,id:string)=>ownerSpoke(task)||(ownerApproved(task)&&(id==='extensions'||id==='extension-spec'));
export function guideIndex(task?:any){return guides().filter(g=>!task||!g.ownerOnly||seesOwner(task,g.id)).map(({id,title,label,after})=>({id,title,...label?{label}:{},...after?{after}:{}}));}
export function readGuide(id:string,task?:any){const guide=guides().find(g=>g.id===id);if(!guide)throw Object.assign(new Error('指南不存在'),{statusCode:404});if(task&&guide.ownerOnly&&!seesOwner(task,id))throw Object.assign(new Error(`这份指南只用于${OWNER}本人发起的任务`),{statusCode:403});return {id,title:guide.title,body:readFileSync(guide.file,'utf8')};}
// A webhook's task reads only its own history (access/hook.ts); others their space's, the private space everything.
function readable(w:any,space:string,id:string){
 const origin=JSON.parse(w.task?.origin||'{}');
 if(fromHook(origin))return id===w.task_id;
 if(!webTaskVisible(w.task,id))return false;
 return w.space_id==='private'||peerSpaces(w.space_id).includes(space)||space==='shared';
}
export function knowledge(w:any,input:any){
 const space=readSpace(w.task);
 if(input?.id||input?.path){
  const page={id:input.id?String(input.id):undefined,path:input.path?String(input.path):undefined};
  return kbRead(space,page,input.spaceId?String(input.spaceId):undefined);
 }
 return kbSearch(space,String(input?.query||'').slice(0,300),Math.min(30,Math.max(1,Number(input?.limit)||12)),input?.spaceId?String(input.spaceId):undefined);
}
// A task id or a prefix of at least 6 characters (the model quotes 8-hex prefixes).
function findTask(ref:string):any{
 const exact=db.prepare('SELECT id,space_id,title,status,executor FROM tasks WHERE id=?').get(ref);
 if(exact||!/^[0-9a-f-]{6,}$/i.test(ref))return exact;
 const hits=db.prepare("SELECT id,space_id,title,status,executor FROM tasks WHERE id LIKE ? LIMIT 2").all(ref.toLowerCase()+'%') as any[];
 if(hits.length>1)throw Object.assign(new Error(`任务编号 ${ref} 对应多个任务，请给更长的编号`),{statusCode:400});
 return hits[0];
}
export function taskHistory(w:any,input:any){const ref=String(input?.taskId||w.task_id).trim(),t:any=findTask(ref);if(!t)throw Object.assign(new Error(`没有编号为 ${ref} 的任务`),{statusCode:404});if(!readable(w,t.space_id,t.id))throw Object.assign(new Error('这个任务属于你当前不能读取的范围（别的公司或别人的请求）'),{statusCode:403});const id=t.id;const limit=Math.min(30,Math.max(1,Number(input?.limit)||10));if(input?.section==='operations')return db.prepare('SELECT id,tool,status,result,created FROM operations WHERE task_id=? ORDER BY created DESC LIMIT ?').all(id,limit);const extra=input?.section?sectionOf('history',String(input.section)):null;if(extra)return extra.run(id,limit);if(input?.checkpointId){return db.prepare('SELECT * FROM checkpoints WHERE task_id=? AND id=?').get(id,Number(input.checkpointId))||null;}return {task:t,records:db.prepare('SELECT id,executor,kind,substr(text,1,500) preview,created FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT ?').all(id,limit)};}
