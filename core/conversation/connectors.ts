import {randomUUID} from 'node:crypto';
import {db, credential, getSetting, setSetting, event, now, collabSettings} from '../store.ts';
import {ownerDestination, enqueue} from './collab.ts';
import {allChannels, botChannels, channelIds, channelOf, channelTool, type RichMessage} from '../channel.ts';
import {receive} from './inbound.ts';
import {taskRoots} from '../container/files.ts';
import {gitlabTool} from '../tools/gitlab.ts';
import {gitRemoteTool} from '../tools/gitremote.ts';
import {githubTool} from '../tools/github.ts';
import {opsTool} from '../broker/ops.ts';
import {OWNER} from '../profile.mjs';
import {disclosable, globalGroupAllowed, isSupervisor, ownerReleased, ownerSeat} from '../access/index.ts';
const connections=new Map<string,any>();
// deliverOutbox polls by status every 3 s; inbound replies look up Herald's sent messages by platform id.
db.exec('CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status,created); CREATE INDEX IF NOT EXISTS outbox_platform_message ON outbox(platform_message_id)');
// down: the connection could not start (start() threw); the card shows it as needing action until a start succeeds.
function status(space:string,kind:string,message:string,down=false){const c=getSetting('connections',{});c[space+':'+kind]={message,updated:now(),...(down?{down:true}:{})};setSetting('connections',c);event(down?'error':'connection',message,space);}
// Connections: every configured bot of every channel (channels/<id>/channel.ts) is started here; messages go to the
// shared pipeline (inbound.ts).
// A channel whose start() throws is marked down (logged, an error event, the card needs action); the others and the
// service keep going. Returns whether it started.
export async function restartConnectors(space:string,kind:string){const key=space+':'+kind,old=connections.get(key);if(old){try{old.stop?.();}catch{}connections.delete(key);}
 const ch=channelOf(kind),c=credential(space,kind);if(!ch||!c?.enabled)return false;
 try{
  const stop=await ch.start(space,c,{receive:(m,x)=>receive(ch,space,c,m,x),status:(text)=>status(space,kind,text)});if(stop)connections.set(key,stop);
 }catch(e:any){
  const why=String(e?.message||e).slice(0,200);console.error(`[channel ${kind}] ${space}: start failed:`,why);status(space,kind,`连接启动失败：${why}`,true);return false;
 }
 const live=getSetting('connections',{})||{};if(live[key]?.down){delete live[key];setSetting('connections',live);}
 return true;
}
/** One catch-up pass of every channel that polls. */
export const pollNow=async()=>{for(const ch of allChannels())if(ch.poll){try{await ch.poll({receive:(space,c,m,x)=>receive(ch,space,c,m,x)});}catch(e:any){event('error',`${ch.label} 群消息巡检失败：`+String(e?.message).slice(0,200));}}};
export async function startConnectors(){const kinds=channelIds();for(const c of db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(()=>'?').join(',')||"''"})`).all(...kinds) as any[])await restartConnectors(c.space_id,c.kind);
 const tick=()=>{void pollNow().catch(e=>event('error','群消息巡检失败：'+String(e?.message).slice(0,200))).finally(()=>{setTimeout(tick,collabSettings().pollSeconds*1000).unref();});};setTimeout(tick,15000).unref();}
// A send with no definite answer (timeout, 5xx, rate limit) is retried after these delays, within RETRY_WINDOW_MS of
// its first try, on channels where a repeat cannot post twice; a refusal fails at once; anything else stays 'unknown'.
const RETRY_MS=[30e3,120e3,600e3],RETRY_WINDOW_MS=50*60e3;
function undelivered(o:any,error:string,t:any,refused=false){
 let origin:any={};try{origin=JSON.parse(o.origin);}catch{}
 const n=(o.attempts||0)+1,since=Date.parse(o.not_before||o.created);
 if(!refused&&channelOf(origin.platform)?.idempotentDelivery&&n<=RETRY_MS.length&&Date.now()-since<RETRY_WINDOW_MS){
  db.prepare("UPDATE outbox SET status='pending',attempts=?,retry_at=?,error=? WHERE id=?").run(n,new Date(Date.now()+RETRY_MS[n-1]).toISOString(),error,o.id);
  return;
 }
 const status=refused?'failed':'unknown';
 db.prepare('UPDATE outbox SET status=?,attempts=?,error=? WHERE id=?').run(status,n,(refused?'平台拒绝：':'投递未确认（为避免重复发送不再重试）：')+error,o.id);
 event('delivery',`消息${refused?'被平台拒绝':'投递未确认'}：${error.slice(0,200)}`,t?.space_id||null,o.task_id);
 // Whoever asked got nothing: the owner hears of it (not for his own notices, which would only fail the same way).
 if(['result','message','question'].includes(o.kind)&&!origin.privateOnly&&!origin.ownerDM){
  const where=origin.isPrivate?'私聊':'群里';
  queuePrivateBrief(`⚠️ 一条发往${where}的回复没有${refused?'发出去（平台拒绝）':'确认送达'}：${error.slice(0,160)}\n任务：${o.task_id?String(o.task_id).slice(0,8):'无'}\n开头：${String(o.body).replace(/\s+/g,' ').slice(0,120)}`);
 }
}
let delivering=false,deliverAgain=false,recovered=false;
const blockOutbox=(id:string,error:string)=>db.prepare("UPDATE outbox SET status='blocked',error=? WHERE id=?").run(error,id);
export async function deliverOutbox(){
 // Called on every enqueue (and every 3 s as a fallback); a call during a pass runs another pass right after it.
 if(delivering){deliverAgain=true;return;}delivering=true;
 try{
  // A send cut off by a restart may or may not have reached the platform: retried where that is safe, else left for the owner.
  if(!recovered){recovered=true;for(const o of db.prepare("SELECT * FROM outbox WHERE status='sending'").all() as any[])undelivered(o,'服务重启时正在投递，结果未确认',null);}
  // Timed messages (send_message at) wait for their time; the 3 s fallback pass picks them up when it comes.
  for(const o of db.prepare("SELECT * FROM outbox WHERE status='pending' AND (not_before IS NULL OR not_before<=?) AND (retry_at IS NULL OR retry_at<=?) ORDER BY coalesce(not_before,created) LIMIT 10").all(now(),now()) as any[]){
   let origin=JSON.parse(o.origin);
   // Older operation notifications only kept the approval reference. Recover their source before touching a channel.
   const approval:any=!o.task_id&&o.kind==='opapproval'&&db.prepare('SELECT task_id FROM op_approvals WHERE id=?').get(o.ref);
   const sourceId=o.task_id||approval?.task_id;
   const t:any=sourceId&&db.prepare('SELECT id,space_id,taint,origin,mode,approved,session_key,status FROM tasks WHERE id=?').get(sourceId);
   if(o.not_before&&t?.status==='cancelled'){blockOutbox(o.id,'任务已取消，定时消息不再发送');continue;}
   if(origin.test||JSON.parse(t?.origin||'{}').test){
    blockOutbox(o.id,'测试任务仅在终端显示');
    if(t)event('cli_message',o.body,t.space_id,t.id);
    continue;
   }
   const c=credential(origin.configSpace,origin.platform);
   // A bot that was removed, replaced or switched off will never deliver this; don't let it hold up the queue.
   if(!c||String(c.appId)!==String(origin.appId)){blockOutbox(o.id,'机器人连接已删除或已更换');continue;}
   if(!c.enabled){blockOutbox(o.id,'机器人连接已停用');continue;}
   if(origin.globalGroup&&!globalGroupAllowed(origin.configSpace,origin.platform,c,origin.chatId)){blockOutbox(o.id,'该群的全局权限已撤销');continue;}
   // Group delivery follows what the task actually read: anything beyond this company and shared knowledge goes to the owner only.
   if(t&&o.kind!=='notice'&&!ownerSeat(origin)&&!ownerReleased(t)&&!disclosable(t,origin)){
    const asker=JSON.parse(t.origin||'{}');if(!asker.isOwner)enqueue(origin,`这项涉及其他公司或私人资料，结果已转给${OWNER}。`,{kind:'notice'});
    origin={...ownerDestination(origin.configSpace,origin.platform,c),messageId:null};
    db.prepare('UPDATE outbox SET origin=? WHERE id=?').run(JSON.stringify(origin),o.id);
   }
   const ownerOnly=(t?.space_id==='private'&&origin.isPrivate)||origin.privateOnly;
   if(ownerOnly&&(!isSupervisor(origin.configSpace,origin.platform,c.appId)||!origin.isPrivate||origin.senderId!==c.ownerId||origin.chatId!==c.privateChatId)){blockOutbox(o.id,'私人结果投递边界不匹配');continue;}
   if(origin.ownerDM&&origin.openId!==c.ownerId){blockOutbox(o.id,'本人私信对象不匹配');continue;}
   db.prepare("UPDATE outbox SET status='sending' WHERE id=?").run(o.id);
   try{
    const files=JSON.parse(o.attachments||'[]') as {path:string,name:string}[];
    // Attachments are read only from the sending task's own folders (checked again here, at the moment of reading).
    const roots=t?taskRoots(t):[];
    const ch=channelOf(origin.platform);if(!ch)throw new Error('通道未加载：'+origin.platform);
    const platformId=await ch.deliver(c,origin,o,files,roots);
    db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=? WHERE id=?").run(platformId,now(),o.id);
   }catch(e:any){undelivered(o,String(e?.response?.data?.msg||e?.message||e).slice(0,300),t,!!e?.refused);}
  }
 }finally{delivering=false;if(deliverAgain){deliverAgain=false;setImmediate(()=>void deliverOutbox().catch(()=>{}));}}
}
export async function performTool(w:any,body:any,_saveDoc:any){
 // A channel's own tool (e.g. Feishu's lark), then the core's tools.
 const ct=channelTool(String(body?.tool||''));if(ct)return ct.run(w,body);
 if(body?.tool==='gitlab')return gitlabTool(w,body);
 if(body?.tool==='git')return gitRemoteTool(w,body);
 if(body?.tool==='github')return githubTool(w,body);
 if(body?.tool==='ops')return opsTool(w,body);
 throw Object.assign(new Error('未知工具'),{statusCode:400});
}
/** A message to the owner's private chat with the supervisor bot; rich: its structured form (shown as a card). */
export function queuePrivateBrief(text:string,rich?:RichMessage){
 const kinds=botChannels();for(const row of db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(()=>'?').join(',')||"''"}) ORDER BY space_id`).all(...kinds) as any[]){const c=credential(row.space_id,row.kind);if(!c?.enabled||!c.privateChatId||!isSupervisor(row.space_id,row.kind,c.appId))continue;
 const origin={platform:row.kind,configSpace:row.space_id,appId:c.appId,senderId:c.ownerId,chatId:c.privateChatId,isPrivate:true};
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,rich) VALUES(?,?,?,?,?,?)').run(randomUUID(),null,JSON.stringify({...origin,privateOnly:true}),text,now(),rich?JSON.stringify(rich):null);break;
 }
}

/** Changes the structured form of a message already sent and redraws it where the platform can (a digest card kept
 *  current through the day). False when it can't (not sent yet, no card, platform without redraw): send a new one. */
export async function redrawSent(outboxId: string, rich: RichMessage, body: string): Promise<boolean> {
 const o: any = db.prepare("SELECT * FROM outbox WHERE id=? AND status='sent' AND platform_message_id IS NOT NULL").get(outboxId);
 if (!o) return false;
 const origin = JSON.parse(o.origin || '{}');
 const ch = channelOf(origin.platform);
 const c = ch && credential(origin.configSpace, ch.id);
 if (!ch?.redraw || !c) return false;
 db.prepare('UPDATE outbox SET rich=?,body=? WHERE id=?').run(JSON.stringify(rich), body, o.id);
 try {
  await ch.redraw(c, o.platform_message_id, {...o, rich: JSON.stringify(rich), body});
  return true;
 } catch (e: any) {
  console.error('[redraw]', String(e?.message || e).slice(0, 200));
  return false;
 }
}
