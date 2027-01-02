import {remoteWorker,workerArgs} from '../../tasks/placement-provider.ts';
import {groupQuietUntil} from '../../conversation/quiet-hours.ts';
import {t as tr, translate, localeForOrigin} from '../../i18n/server.ts';
// Broker routes — Talking to people: the inbox, messages (with the disclosure check), images, follow-up wakes.
// Registered by messagesRoutes: POST /inbox, /schedule (a follow-up wake), /send (send_message: to the chat, another
// group, the owner, or a CLI requester's terminal), /image (read an image from the task's container for the model).
import {db, credential, event, getSpace, listSpaces, now} from '../../store.ts';
import type {RichMessage} from '../../channel.ts';
import {channelIds,channelOf} from '../../channel.ts';
import {inbox, enqueue, outboundProblems, sameReplyTarget, stripMarker, isOwnerDestination, bigramSet, overlapShare, taintOf, canContinueChat, currentChatBranch, registerChat} from '../../conversation/collab.ts';
import {ownerInboxFor,ownerInboxVia} from '../inbox.ts';
import {noticeTaskTitle} from '../../conversation/decision-notice.ts';
import {exec} from '../../tasks/scheduler.ts';
import {attachmentsFor,resolveAttachments} from '../../container/files.ts';
import {checkPdfAttachment} from '../../container/pdf-check.ts';
import {createTempDownload} from '../../api/artifacts.ts';
import {validateRecurrence} from '../../tasks/recurrence.ts';
import {taskFolders} from '../../extensions.ts';
import {placeTaskReply,woke} from '../../conversation/conversation.ts';
import {AGENT,OWNER,TZ_LABEL,localTime} from '../../profile.mjs';
import {ownerApproved,ownerSpoke} from '../../access/who.ts';
import {decidesApproval} from '../../conversation/owner-commands.ts';
import {globalGroupAllowed, can} from '../../access/index.ts';
import {credentialRevision,reverifyTask} from '../../access/policy-engine.ts';

import type {FastifyInstance} from 'fastify';
import {worker, tracked} from '../context.ts';

const MIN_WAKE_DELAY_MS=30000;
const GUEST_MAX_WAKE_MS=24*3600e3;
const WAKE_REASON_MAX=500;
const MESSAGE_MAX=20000;
const TASK_MESSAGE_CAP=50;
const SENT_THIS_ROUND_SQL="SELECT COUNT(*) n FROM outbox WHERE task_id=? AND kind='message' AND created>=coalesce((SELECT MAX(created) FROM events WHERE task_id=? AND kind='running'),'')";
const CLI_PROGRESS_CAP=30;
const ASKED_MAX=4000;
const QUESTION_TITLE_MAX=40;
const IMAGE_TIMEOUT_MS=30000;
const IMAGE_MAX_BUFFER=15*1024*1024;
const ERROR_TAIL=400;

// POST /schedule: the task asks to be woken again at `at` (stored as pending_schedule, applied when the run ends).
function scheduleWake(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 const at=new Date(b.at);
 if(!Number.isFinite(at.getTime())||at.getTime()<=Date.now()+MIN_WAKE_DELAY_MS){
  return reply.code(400).send({error:tr("at must be an ISO timestamp at least 30 seconds from now.", "at 必须是至少 30 秒后的 ISO 时间")});
 }
 const why=can(w.task,'wake.schedule');
 if(why)return reply.code(403).send({error:why});
 if(w.space_id==='guest'&&at.getTime()-Date.now()>GUEST_MAX_WAKE_MS){
  return reply.code(400).send({error:tr("A CLI request can schedule a wake up to 24 hours ahead.", "命令行请求最多安排 24 小时内的唤醒")});
 }
 const pending={at:at.toISOString(),reason:String(b.reason||tr("Continue authorized work", "继续已授权工作")).slice(0,WAKE_REASON_MAX)};
 db.prepare('UPDATE tasks SET pending_schedule=? WHERE id=?').run(JSON.stringify(pending),w.task_id);
 // Optional structured recurrence and report routing stored on task origin so server continues/routes reliably.
 if(b.recurrence===null){
  db.prepare("UPDATE tasks SET origin=json_remove(origin,'$.recurrence') WHERE id=?").run(w.task_id);
 }else if(b.recurrence!==undefined){
  let rec:any;
  try{rec=validateRecurrence(b.recurrence);}catch(e:any){return reply.code(400).send({error:e.message});}
  db.prepare("UPDATE tasks SET origin=json_set(origin,'$.recurrence',json(?)) WHERE id=?").run(JSON.stringify(rec),w.task_id);
 }
 if(b.reportTo==='owner'){
  db.prepare("UPDATE tasks SET origin=json_set(origin,'$.reportTo','owner') WHERE id=?").run(w.task_id);
 }else if(b.reportTo===null){
  db.prepare("UPDATE tasks SET origin=json_remove(origin,'$.reportTo') WHERE id=?").run(w.task_id);
 }
 return {ok:true,at:at.toISOString()};
}

// A CLI request: the message goes to the requester's terminal (herald ask / status print it as it arrives), nowhere else.
function sendToTerminal(w:any,b:any,reply:any,text:string,files:any[]){
 if(b.to==='owner'||b.chatId)return reply.code(403).send({error:tr("CLI messages can only go to the requester's terminal.", "命令行请求的消息只发到对方终端，不能发给别人")});
 const n:any=db.prepare("SELECT COUNT(*) n FROM events WHERE task_id=? AND kind='cli_message'").get(w.task_id);
 if(n.n>=CLI_PROGRESS_CAP)return reply.code(429).send({error:tr("Already sent 30 updates. Put any remaining details in the final response.", "本请求已发 30 条进展，剩下的放进最终答复")});
 const note=files.length?tr("\n({length} attachments. Save them under /workspace/out/ and ask the requester to use herald get.)", "\n（附件 {length} 个：放在 /workspace/out/ 后让对方用 herald get 下载）", {length: files.length}):'';
 event('cli_message',text+note,w.space_id,w.task_id);
 return {ok:true,delivered:tr("Requester's terminal", "对方终端")};
}

// Resolve an explicit replyTo ID for a group chat:
// - If the caller passed a Feishu topic thread_id (`omt_...`), resolve it to the topic's earliest `om_...`
//   message recorded in `chat_messages`, or return an error rather than failing with 99992354.
// - For a normal `om_...` message ID, also attach its known `thread_id` if present in `chat_messages`.
export function resolveReplyTarget(appId:string,chatId:string,rawReplyTo:unknown):{messageId:string|null,threadId:string|null,error?:string}{
 const id=String(rawReplyTo||'').trim();
 if(!id)return {messageId:null,threadId:null};
 if(id.startsWith('omt_')){
  const row:any=db.prepare("SELECT message_id,thread_id FROM chat_messages WHERE app_id=? AND chat_id=? AND thread_id=? AND message_id LIKE 'om_%' ORDER BY created ASC LIMIT 1").get(appId,chatId,id);
  if(!row?.message_id){
   return {messageId:null,threadId:null,error:tr("replyTo needs a message_id (om_...) in the thread, not the thread ID ({id}).", "replyTo 不能直接传话题 ID（{id}），请传该话题内任意一条消息的 message_id（om_...）后再回复", {id})};
  }
  return {messageId:String(row.message_id),threadId:String(row.thread_id||id)};
 }
 const row:any=db.prepare('SELECT thread_id FROM chat_messages WHERE app_id=? AND chat_id=? AND message_id=? LIMIT 1').get(appId,chatId,id);
 return {messageId:id,threadId:row?.thread_id?String(row.thread_id):null};
}

const CHAT_ID_RE=/^[A-Za-z0-9._-]{1,128}$/;
const isValidChatId=(id:string)=>CHAT_ID_RE.test(id)&&!id.includes('..');
const MAX_RESOLVE_PROBES_PER_TASK=8;
const MAX_TASK_PROBE_CACHE=2000;
const NEGATIVE_RESOLVE_TTL_MS=60_000;
const MAX_NEGATIVE_CACHE=4000;
const RESOLVE_TIMEOUT_MS=8_000;
const RESOLVE_CONCURRENCY=3;
const taskResolveProbes=new Map<string,number>();
const negativeResolveCache=new Map<string,number>();
const inFlightResolves=new Map<string,Promise<{member:boolean;name?:string}|null>>();

function bumpTaskResolveProbes(taskId:string,nextCount:number){
 taskResolveProbes.delete(taskId);
 taskResolveProbes.set(taskId,nextCount);
 while(taskResolveProbes.size>MAX_TASK_PROBE_CACHE){
  const oldest=taskResolveProbes.keys().next().value;
  if(oldest===undefined)break;
  taskResolveProbes.delete(oldest);
 }
}
function setNegativeResolveCache(key:string,expiresAt:number){
 const nowMs=Date.now();
 negativeResolveCache.delete(key);
 if(negativeResolveCache.size>=MAX_NEGATIVE_CACHE){
  for(const [k,exp] of negativeResolveCache){
   if(exp<=nowMs)negativeResolveCache.delete(k);
  }
 }
 while(negativeResolveCache.size>=MAX_NEGATIVE_CACHE){
  const oldest=negativeResolveCache.keys().next().value;
  if(oldest===undefined)break;
  negativeResolveCache.delete(oldest);
 }
 negativeResolveCache.set(key,expiresAt);
}
function withResolveTimeout<T>(p:Promise<T>):Promise<T>{
 return new Promise<T>((resolve,reject)=>{
  const t=setTimeout(()=>reject(new Error('resolveChat timeout')),RESOLVE_TIMEOUT_MS);
  t.unref?.();
  p.then(v=>{clearTimeout(t);resolve(v);},e=>{clearTimeout(t);reject(e);});
 });
}
function probeResolveChat(
 key:string,
 ch:NonNullable<ReturnType<typeof channelOf>>,
 cfg:any,
 spaceId:string,
 chatId:string,
):Promise<{member:boolean;name?:string}|null>{
 const existing=inFlightResolves.get(key);
 if(existing)return existing;
 const p=withResolveTimeout(Promise.resolve().then(()=>ch.resolveChat!(cfg,spaceId,chatId)))
  .catch(()=>null)
  .finally(()=>{
   if(inFlightResolves.get(key)===p)inFlightResolves.delete(key);
  });
 inFlightResolves.set(key,p);
 return p;
}

// Another group the bot is a member of. Returns {target, worker} or {error: reply already sent}.
async function otherChatTarget(req:any,w:any,b:any,reply:any):Promise<{target?:any,worker?:any,error?:any}>{
 const why=can(w.task,'message.otherChat');
 if(why)return {error:reply.code(403).send({error:why})};
 // Historic messages are not evidence of current membership. Only dispatch
 // to a unique, enabled group connection in the caller's permitted scope.
 const web=JSON.parse(w.task.origin).platform==='web';
 const chatId=String(b.chatId||'').trim();
 const rows=db.prepare("SELECT app_id,space_id,chat_id FROM chats WHERE chat_id=? AND kind='group' AND member=1").all(chatId);
 if(web && rows.length && rows.every(r=>r.space_id!==w.space_id))return {error:reply.code(403).send({error:tr("Web tasks can send messages only to groups in the current workspace.", "网页任务只能向当前空间的群发送消息")})};
 const targets:any[]=[];
 for(const row of rows){
  if(web && row.space_id!==w.space_id)continue;
  for(const platform of channelIds()){
   const cfg=credential(String(row.space_id),platform);
   if(cfg?.enabled && cfg.appId && cfg.appId===row.app_id)targets.push({chat:row,platform,cfg});
  }
 }
 // On cache miss (e.g. newly joined group when event push is active and polling is off), probe enabled channels that support resolveChat.
 const resolvePlatforms=channelIds().filter(p=>typeof channelOf(p)?.resolveChat==='function');
 if(!targets.length && resolvePlatforms.length && isValidChatId(chatId)){
  const used=taskResolveProbes.get(w.task_id)||0;
  if(used<MAX_RESOLVE_PROBES_PER_TASK){
   const allowedSpaces=(web||w.space_id!=='private')
    ?[w.space_id]
    :listSpaces().map((s:any)=>String(s.id)).sort();
   type ProbeCandidate={
    spaceId:string;
    platform:string;
    ch:NonNullable<ReturnType<typeof channelOf>>;
    cfg:any;
    cacheKey:string;
    revBefore:string;
   };
   const candidates:ProbeCandidate[]=[];
   const nowMs=Date.now();
   for(const spaceId of allowedSpaces){
    const sp=getSpace(spaceId);
    if(!sp)continue;
    for(const platform of resolvePlatforms){
     if(!sp.connectors.includes(platform))continue;
     const ch=channelOf(platform);
     if(!ch?.resolveChat)continue;
     const cfg=credential(spaceId,platform);
     if(!cfg?.enabled || !cfg.appId)continue;
     const cacheKey=`${spaceId}\0${platform}\0${cfg.appId}\0${chatId}`;
     const negUntil=negativeResolveCache.get(cacheKey)||0;
     if(negUntil>nowMs)continue;
     if(negUntil)negativeResolveCache.delete(cacheKey);
     // Never probe or overwrite a chat already bound as p2p or owned by another space on this app.
     const existingBefore:any=db.prepare('SELECT space_id,kind FROM chats WHERE app_id=? AND chat_id=?').get(cfg.appId,chatId);
     if(existingBefore && (existingBefore.kind==='p2p' || existingBefore.space_id!==spaceId))continue;
     candidates.push({spaceId,platform,ch,cfg,cacheKey,revBefore:credentialRevision(spaceId,platform)});
    }
   }
   if(candidates.length){
    bumpTaskResolveProbes(w.task_id,used+1);
    const results=new Array<{member:boolean;name?:string}|null>(candidates.length).fill(null);
    let nextIdx=0;
    const concurrency=Math.min(RESOLVE_CONCURRENCY,candidates.length);
    await Promise.all(Array.from({length:concurrency},async()=>{
     while(true){
      const idx=nextIdx++;
      if(idx>=candidates.length)return;
      const c=candidates[idx];
      results[idx]=await probeResolveChat(c.cacheKey,c.ch,c.cfg,c.spaceId,chatId);
     }
    }));
    // Re-authenticate and reload the live task row after awaiting external I/O so status, grants and taint stay fresh.
    w=worker(req,{fresh:true});
    const sendDeniedAfter=can(w.task,'message.send');
    if(sendDeniedAfter)return {error:reply.code(403).send({error:sendDeniedAfter})};
    const otherDeniedAfter=can(w.task,'message.otherChat');
    if(otherDeniedAfter)return {error:reply.code(403).send({error:otherDeniedAfter})};
    const freshWeb=JSON.parse(w.task.origin).platform==='web';
    for(let i=0;i<candidates.length;i++){
     const c=candidates[i];
     const res=results[i];
     if(freshWeb && c.spaceId!==w.space_id)continue;
     if(!getSpace(c.spaceId)?.connectors.includes(c.platform))continue;
     if(credentialRevision(c.spaceId,c.platform)!==c.revBefore)continue;
     const liveCfg=credential(c.spaceId,c.platform);
     if(!liveCfg?.enabled || liveCfg.appId!==c.cfg.appId)continue;
     const existingAfter:any=db.prepare('SELECT space_id,kind FROM chats WHERE app_id=? AND chat_id=?').get(c.cfg.appId,chatId);
     if(existingAfter && (existingAfter.kind==='p2p' || existingAfter.space_id!==c.spaceId))continue;
     if(!res || typeof res.member!=='boolean')continue;
     if(!res.member){
      setNegativeResolveCache(c.cacheKey,Date.now()+NEGATIVE_RESOLVE_TTL_MS);
      continue;
     }
     negativeResolveCache.delete(c.cacheKey);
     const name=typeof res.name==='string'&&res.name.trim()?res.name.trim().slice(0,200):undefined;
     registerChat(c.cfg.appId,c.spaceId,chatId,{kind:'group',member:1,...(name?{name}:{})});
     targets.push({chat:{app_id:c.cfg.appId,space_id:c.spaceId,chat_id:chatId},platform:c.platform,cfg:liveCfg});
    }
   }
  }
 }
 if(!targets.length)return {error:reply.code(404).send({error:tr("No group with verified membership. Refresh the group list first.", "没有找到已确认成员身份的群，请先刷新群列表")})};
 if(targets.length>1)return {error:reply.code(409).send({error:tr("Several connections match. Send the request from the target group.", "多个连接对应这个群，请从目标群发起请求")})};
 const {chat,platform,cfg}=targets[0];
 const globalGroup=!!channelOf(platform)?.globalGroups&&globalGroupAllowed(String(chat.space_id),platform,cfg,String(chat.chat_id));
 const resolvedReply=b.replyTo?resolveReplyTarget(cfg.appId,String(chat.chat_id),b.replyTo):{messageId:null,threadId:null};
 if(resolvedReply.error)return {error:reply.code(400).send({error:resolvedReply.error})};
 return {target:{platform,configSpace:chat.space_id,appId:cfg.appId,chatId:chat.chat_id,messageId:resolvedReply.messageId,threadId:resolvedReply.threadId,isPrivate:false,globalGroup},worker:w};
}

// POST /send (send_message).
const SEND_AHEAD_MAX_MS=14*86400e3;
async function sendMessage(req:any,reply:any){
 let w=worker(req);
 const b=req.body||{};
 const sendDenied=can(w.task,'message.send');
 if(sendDenied)return reply.code(403).send({error:sendDenied});
 const text=String(b.text||'').trim().slice(0,MESSAGE_MAX);
 // Resolve target before validating attachments so oversized files (e.g. >5MB QQ, >30MB general) turn into expiring links.
 let origin=JSON.parse(w.task.origin);
 if(origin.cli){
  let cliFiles:any[]=[];
  try{cliFiles=attachmentsFor(w.task,b.files);}catch(e:any){return reply.code(400).send({error:e.message});}
  if(!text&&!cliFiles.length)return reply.code(400).send({error:tr("Empty message.", "消息为空")});
  return sendToTerminal(w,b,reply,text,cliFiles);
 }
 let target:any=origin;
 if(b.to==='owner'){
  // An explicit workspace selects its own private messaging route.
  const t=b.via?ownerInboxVia(String(b.via)):ownerInboxFor(w.task);
  if(!t)return reply.code(b.via?400:409).send({error:b.via?tr("The {first} bot cannot message the owner privately. Set via to a company space ID or name.", "没有能私信本人的「{first}」机器人：via 用公司空间 id 或名称", {first: String(b.via).slice(0,40)}):tr("No private chat is available for the owner.", "没有可用的本人私聊入口")});
  if(b.via&&w.space_id==='private'&&!t.privateOnly){
   return reply.code(403).send({error:tr("Private tasks can only use the supervisor chat. Omit via.","私人任务只能发到主机器人私聊，请省略 via。")});
  }
  // Only an owner-initiated work task may choose a different workspace.
  // Automatic supervisor fallback remains available when no local route exists.
  if(b.via&&t.configSpace!==w.space_id)reverifyTask({token:w.token,taskId:w.task_id,requireOwner:true});
  target=t;
 }else if(b.chatId&&b.chatId!==origin.chatId){
  const other=await otherChatTarget(req,w,b,reply);
  if(other.error)return other.error;
  w=other.worker;
  origin=JSON.parse(w.task.origin);
  target=other.target;
 }else if(!origin.chatId)return reply.code(400).send({error:tr("Dashboard tasks require chatId or to=owner.", "看板任务没有聊天来源；请指定 chatId 或 to=owner")});
 else if(b.replyTo){
  const resolvedReply=!origin.isPrivate&&origin.chatId
   ?resolveReplyTarget(String(origin.appId||''),String(origin.chatId),b.replyTo)
   :{messageId:String(b.replyTo),threadId:null};
  if(resolvedReply.error)return reply.code(400).send({error:resolvedReply.error});
  target={...origin,messageId:resolvedReply.messageId,...(resolvedReply.threadId?{threadId:resolvedReply.threadId}:{})};
 }
 const locale=localeForOrigin(target,w.space_id);
 const inlineLimit=target.platform==='qq'?5*1024*1024:30*1024*1024;
 let files:any[]=[],oversized:{path:string,name:string,size:number}[]=[];
 try{
  const res=resolveAttachments(w.task,b.files,inlineLimit);
  files=res.inline;
  oversized=res.oversized;
  for(const f of [...files,...oversized]){
   const pdfCheck=checkPdfAttachment(f.path,f.name);
   if(!pdfCheck.ok)return reply.code(400).send({error:pdfCheck.error,code:pdfCheck.code});
  }
 }catch(e:any){return reply.code(400).send({error:e.message});}
 if(!text&&!files.length&&!oversized.length)return reply.code(400).send({error:tr("Empty message.", "消息为空")});
 // Reset send quotas at each container start so recurring tasks receive a fresh allowance.
 const sent:any=db.prepare(SENT_THIS_ROUND_SQL).get(w.task_id,w.task_id);
 if(sent.n>=TASK_MESSAGE_CAP)return reply.code(429).send({error:tr("Already sent {TASK_MESSAGE_CAP} messages this turn. Put remaining information in the final result.", "这一轮已发送 {TASK_MESSAGE_CAP} 条消息，请把剩余内容放进最终结果", {TASK_MESSAGE_CAP})});
 // at: a message prepared ahead goes out at that time (within a week), e.g. a scheduled report finished early.
 let notBefore:string|null=null;
 if(b.at!==undefined&&b.at!==null&&b.at!==''){
  const ms=Date.parse(String(b.at));
  if(!Number.isFinite(ms))return reply.code(400).send({error:tr("at must be an ISO timestamp.", "at 不是有效的 ISO 时间")});
  if(ms>Date.now()+SEND_AHEAD_MAX_MS)return reply.code(400).send({error:tr("Schedule up to 14 days ahead with at, or use schedule_wake for longer periods.", "at 最多排到 14 天后；更远的用 schedule_wake")});
  if(b.question===true)return reply.code(400).send({error:tr("Questions must be sent immediately.", "问题要马上发，不能定时")});
  if(ms>Date.now())notBefore=new Date(ms).toISOString();
 }
 if (!target.ambient && !target.implicit) notBefore=groupQuietUntil(target,notBefore ? Date.parse(notBefore) : Date.now()) ?? notBefore;
 const discloseDenied=can(w.task,'message.disclose',{target});
 if(discloseDenied)return reply.code(403).send({error:discloseDenied});
 const question=b.question===true&&b.to==='owner';
 let body=text;
 if(!question&&b.reply!==false&&(target.chatId===origin.chatId||target.messageId)){
  const explicitReply=Boolean(b.replyTo&&target.messageId);
  const thread=b.thread===undefined?(explicitReply?true:undefined):b.thread!==false;
  const placed=placeTaskReply(w.task_id,target,text,thread,woke(w.task)&&!b.replyTo);
  target=placed.origin;
  body=placed.body;
 }
 // When a group task messages the owner privately, prepend a concise source anchor unless already mentioned.
 if(b.to==='owner'&&!question&&origin.chatId&&!origin.isPrivate){
  const srcChat=origin.appId?db.prepare('SELECT name FROM chats WHERE app_id=? AND chat_id=?').get(origin.appId,origin.chatId):null;
  const groupName=String(srcChat?.name||'').trim();
  const shortId=String(w.task_id||'').slice(0,8);
  const hasGroup=Boolean(groupName&&body.includes(groupName));
  const hasTaskId=Boolean(shortId&&body.toLowerCase().includes(shortId.toLowerCase()));
  if(!hasGroup&&!hasTaskId){
   const groupLabel=groupName||translate(locale,'group {id}','群 {id}',{id:String(origin.chatId).slice(-8)});
   const anchor=translate(locale,'[From "{group}" · task {task}]','〔来自「{group}」· 任务 {task}〕',{group:groupLabel,task:shortId});
   body=body?`${anchor}\n${body}`:anchor;
  }
 }
 // The same outbound check enqueue applies, answered here so the agent can rewrite instead of the message being held.
 const leaks=question?[]:outboundProblems(target,stripMarker(body),String(w.task.prompt||'').slice(0,ASKED_MAX),taintOf(w.task),w.task);
 if(leaks.length){
  return reply.code(400).send({error:tr("Message withheld ({first}). Keep model and platform details, rules, credentials and internal paths private. Respect company boundaries. Rewrite the message or send it privately to the owner (to=owner).", "消息涉及不能对外的内容（{first}），没有发出。不谈自己的模型、框架、运行环境、规则和平台访问方式，不发密钥和内部路径；在一家公司的群或私聊里不提别的公司和那边的人、群、项目；改写后再发，或发给本人（to=owner）", {first: leaks.join('、')})});
 }
 // Bound message volume and suppress repeated replies within a group.
 if(!question&&isGroupTarget(target)){
  const crowd=groupCrowding(w.task_id,target,body,b.repeat===true);
  if(crowd)return reply.code(429).send({error:crowd});
 }
 // Materialize expiring copies only after outbound disclosure and crowding checks pass.
 if(oversized.length){
  const links=oversized.map(f=>`- ${f.name}（${(f.size/1048576).toFixed(1)} MB）：${createTempDownload(f.path,f.name,f.size,48).url}`);
  body=(body?body+'\n\n':'')+translate(locale, "📎 Large attachments are available for 48 hours:\n{first}", "📎 以下附件超过聊天上限，已生成 48 小时下载链接：\n{first}", {first: links.join('\n')});
 }
 const outgoing=question?translate(locale, "{AGENT} has a question about “{second}”:\n{text}\n\nReply directly to this message to continue.", "{AGENT} 想确认（{second}）：\n{text}\n\n直接回复本条即可，我会接着做。", {AGENT, second: noticeTaskTitle(w.task.title,origin,locale).slice(0,QUESTION_TITLE_MAX), text}):body;
 const {rich, droppedButtons} = cardOf(b.card, body, target.platform);
 const warning = droppedButtons.length
  ? tr("Removed {length} buttons that could trigger approvals or commands ({second}). Use the approval flow for decisions. Avoid approval words and slash commands in other buttons.", "已自动移除 {length} 个可能触发审批或命令的按钮（{second}）；如需让对方批准请走对应审批流程，普通选项请使用不含审批词或斜杠命令的文案。", {length: droppedButtons.length, second: droppedButtons.join('、')})
  : undefined;
 const id=enqueue(target,rich?.buttons?.length?translate(locale, "{outgoing}\n\n(Reply: {second})", "{outgoing}\n\n（回复：{second}）", {outgoing, second: rich.buttons.map(x=>x.label).join(' / ')}):outgoing,{
  rich,
  taskId:w.task_id,
  kind:question?'question':'message',
  ref:question?w.task_id:null,
  replyTo:b.reply===false?null:undefined,
  attachments:files,
  notBefore,
 });
 // Cross-chat handoff: when a private/other session posts a message to a group, notify running tasks in that group
 // with ONLY the already-sent public body (never the private prompt) so they don't keep asking for it.
 if(id&&!question&&!notBefore&&target.appId&&target.platform&&target.chatId&&!target.isPrivate&&target.chatId!==origin.chatId){
  // Store a reference rather than a second copy of text that might still be held or rejected.
  db.prepare(`INSERT INTO task_notices(task_id,from_task,text,created,payload)
   SELECT id,?,'【来自其他会话的同步】',?,? FROM tasks WHERE id!=?
    AND status IN ('running','scheduled') AND mode!='distill'
    AND json_extract(origin,'$.chatId')=? AND json_extract(origin,'$.appId')=?
    AND json_extract(origin,'$.platform')=? AND NOT coalesce(json_extract(origin,'$.isPrivate'),0)`)
   .run(w.task_id,now(),JSON.stringify({outboxId:id}),w.task_id,target.chatId,target.appId,target.platform);
 }
 if(notBefore)return {id,note:tr("Scheduled for {second} {TZ_LABEL}. Do not send a duplicate before then. Cancelling the task also cancels delivery.", "已排定{TZ_LABEL} {second} 发送；到点前不要再发同样内容。任务被取消则不发。", {TZ_LABEL, second: localTime(notBefore)}),...(warning?{warning}:{})};
 return {id,note:question?tr("Question sent privately to the owner. Finish this turn or continue independent work. The owner’s reply resumes the conversation.", "问题已发给本人；本轮可以先结束或继续不依赖答案的部分，本人回复后会自动接续本会话。"):undefined,...(warning?{warning}:{})};
}

// Folders an image may be read from inside the container; extensions' task folders (taskFolders) are added per task.
const IMAGE_FOLDERS=['/workspace/','/session/','/tmp/','/companies/'];
// Normalised inside the container: any format Pillow reads, downscaled so the model accepts it. argv[2]: the allowed folders (JSON).
const IMAGE_SCRIPT=`import sys,os,io,json,base64
from PIL import Image,ImageOps
p=os.path.realpath(sys.argv[1])
if not any(p.startswith(x) for x in json.loads(sys.argv[2])):raise SystemExit('Image path outside task')
raw=open(p,'rb').read()
if len(raw)>40*1024*1024:raise SystemExit('Image exceeds 40 MiB')
im=Image.open(io.BytesIO(raw));fmt=(im.format or '').upper()
if fmt in ('PNG','JPEG','GIF','WEBP') and len(raw)<=3500000 and max(im.size)<=2000:print(json.dumps({'mimeType':'image/'+fmt.lower(),'data':base64.b64encode(raw).decode()}));raise SystemExit
im.seek(0) if hasattr(im,'seek') else None
im=ImageOps.exif_transpose(im);im.thumbnail((2000,2000))
if im.mode not in ('RGB','L'):bg=Image.new('RGB',im.size,'white');bg.paste(im.convert('RGBA'),mask=im.convert('RGBA').split()[-1]);im=bg
q=88
while True:
  b=io.BytesIO();im.save(b,'JPEG',quality=q);
  if b.tell()<=3500000 or q<=40:break
  q-=12
print(json.dumps({'mimeType':'image/jpeg','data':base64.b64encode(b.getvalue()).decode(),'note':f'converted from {fmt or "unknown"} {len(raw)} bytes'}))`;

// POST /image: the image as {mimeType,data} for the model.
async function readImage(req:any,reply:any){
 const w=worker(req);
 if(typeof req.body?.path!=='string')return reply.code(400).send({error:tr("Invalid image path.", "图片路径无效")});
 try{
  const folders=[...IMAGE_FOLDERS,...taskFolders(w.task).map(f=>f.target+'/')];
  const args=['exec',w.task.container,'/opt/python/bin/python','-I','-c',IMAGE_SCRIPT,req.body.path,JSON.stringify(folders)];
  const command=await workerArgs(w.task.container,args);
  if(remoteWorker(w.task.container)&&worker(req,{fresh:true}).task.container!==w.task.container)throw Error();
  const r=await exec('docker',command,{maxBuffer:IMAGE_MAX_BUFFER,timeout:IMAGE_TIMEOUT_MS});
  return JSON.parse(r.stdout);
 }catch(e:any){
  if(remoteWorker(w.task.container))return reply.code(502).send({error:tr('Cannot read the image on this worker.','无法从执行节点读取图片。')});
  return reply.code(400).send({error:String(e.stderr||e.message||e).slice(-ERROR_TAIL)});
 }
}

// Recall bot messages on explicit owner instruction, subject to platform restrictions.
// Select by outbox ID prefix or by count in the target chat.
// send_message's card: the same message laid out for people (a card in private chats and the owner's chats; plain
// text elsewhere, with the reply options appended). Buttons reply as the reader.
const CARD_TONES=['info','decide','done','fail','warn'];
const unsafeButton=(l:string)=>l.trim().startsWith('/')||decidesApproval(l);
function cardOf(c:any,body:string,platform?:string):{rich?:RichMessage,droppedButtons:string[]}{
 if(!c||typeof c!=='object')return {droppedButtons:[]};
 const str=(x:any,n:number)=>typeof x==='string'&&x.trim()?x.trim().slice(0,n):undefined;
 const title=str(c.title,60);
 if(!title)return {droppedButtons:[]};
 const list=(x:any)=>Array.isArray(x)?x:[];
 const droppedButtons:string[]=[];
 const buttons=list(c.buttons).map((x:any)=>str(x?.label,16)||'').filter((l:string)=>{
  if(!l)return false;
  if(unsafeButton(l)){droppedButtons.push(l);return false;}
  return true;
 }).map((l:string)=>({label:l,reply:l})).slice(0,6);
 const links=list(c.links).map((l:any)=>({label:str(l?.label,20)||'',url:str(l?.url,2000)||''})).filter((l:any)=>l.label&&/^https?:\/\//.test(l.url)).slice(0,4);
 const fields=list(c.fields).map((f:any)=>({label:str(f?.label,20)||'',value:str(f?.value,200)||''})).filter((f:any)=>f.label&&f.value).slice(0,12);
 // A title alone adds chrome to a message the recipient can already read.
 if(!buttons.length && !links.length && !fields.length && !str(c.headline,120))return {droppedButtons};
 const features=platform?channelOf(platform)?.cards:undefined;
 const supportsLayout=!features||features.includes('buttonLayout');
 return {
  droppedButtons,
  rich:{
   title,
   tone:CARD_TONES.includes(c.tone)?c.tone:'info',
   headline:str(c.headline,120),
   lines:body.split('\n'),
   fields,links,
   // A tap sends exactly the words on the button (nothing hidden behind a harmless label), and never an approval or a
   // command: a model-made card must not be a way to make the owner approve something unseen.
   buttons,
   buttonLayout:supportsLayout&&(c.buttonLayout==='row'||c.buttonLayout==='column')?c.buttonLayout:undefined,
   supersedeKey:typeof c.supersedeKey==='string' && c.supersedeKey.length<=80 ? c.supersedeKey.trim() || undefined : undefined,
  },
 };
}

// The current message goes on in another conversation of the same chat (conversation.ts warmSessions): a new task
// in that conversation's session, same asker and approval, so it answers with its own context.
async function transferMessage(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 const origin=JSON.parse(w.task.origin||'{}');
 const prefix=String(b.task||'').trim().toLowerCase().replace(/[^0-9a-f-]/g,'');
 if(prefix.length<6)return reply.code(400).send({error:tr("Provide at least six characters of the task ID.", "task 至少给 6 位编号")});
 const target:any=db.prepare("SELECT id,session_key,title,space_id,origin,mode,approved FROM tasks WHERE id LIKE ? AND space_id=? AND session_key IS NOT NULL ORDER BY updated DESC LIMIT 1")
  .get(prefix+'%',w.task.space_id);
 if(!canContinueChat(w.task,target))return reply.code(404).send({error:tr("No compatible session in this chat.", "同一聊天里没有可接续的会话")});
 if(target.session_key===w.task.session_key)return reply.code(400).send({error:tr("Already in the target session. Answer here.", "就是当前会话，直接回答即可")});
 // No hand-on of a handed-on message (no ping-pong), and never into a conversation sealed for what it read (taint).
 if(origin.transferred)return reply.code(400).send({error:tr("The message was already transferred. Answer here.", "这条消息已经是转过来的，直接回答")});
 if(!currentChatBranch(target))return reply.code(403).send({error:tr("The session rotated or contains information that cannot be shared here. Answer here.", "那个会话已轮换或读过不能对这里公开的内容，请直接回答")});
 const {taskCreate}=await import('../../tasks/scheduler.ts');
 const id=await taskCreate(w.task.space_id,w.task.title,w.task.prompt,w.task.mode,{...origin,transferred:true},!!w.task.approved,target.session_key);
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.handedTo',?) WHERE id=?").run(id,w.task.id);
 db.prepare('UPDATE chat_messages SET task_id=? WHERE task_id=?').run(id,w.task.id);
 event('progress',tr("Transferred to “{first}” ({second}).", "已转给会话「{first}」接着处理（{second}）", {first: String(target.title).slice(0,40), second: id.slice(0,8)}),w.task.space_id,w.task.id);
 return {ok:true,task:id.slice(0,8),note:tr("Handoff complete. Return only [静默] for this turn.", "已转交；本轮只回「[静默]」")};
}
async function unsendMessages(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 if(!ownerSpoke(w.task)&&!ownerApproved(w.task))return reply.code(403).send({error:tr("Only {OWNER} or an explicitly approved request may recall messages.", "只有{OWNER}本人或亲自批准的请求能撤回消息", {OWNER})});
 const origin=JSON.parse(w.task.origin||'{}');
 const ref=String(b.ref||'').trim();
 const rows:any[]=ref
  ?db.prepare("SELECT * FROM outbox WHERE id LIKE ? AND status='sent' AND platform_message_id IS NOT NULL").all(ref.replace(/[%_]/g,'')+'%')
  :db.prepare("SELECT * FROM outbox WHERE status='sent' AND platform_message_id IS NOT NULL AND json_extract(origin,'$.chatId')=? ORDER BY created DESC LIMIT ?")
   .all(String(b.chatId||origin.chatId||''),Math.max(1,Number(b.count)||1));
 if(!rows.length)return reply.code(404).send({error:tr("No sent messages eligible for recall in this chat or matching ref.", "没找到可撤回的已发消息（本聊天或指定的 ref）")});
 if(rows.length>1&&ref)return reply.code(400).send({error:tr("Several messages match ref. Use a longer prefix.", "ref 对应多条消息，请给更长的前缀")});
 const done:string[]=[],failed:string[]=[];
 for(const r of rows){
  const o=JSON.parse(r.origin||'{}'),ch=channelOf(String(o.platform||''));
  const c=credential(o.configSpace,o.platform);
  if(!ch?.unsend||!c){failed.push(tr("{first} does not support recall.", "{first}：这个平台还不能撤回", {first: r.id.slice(0,8)}));continue;}
  try{
   await ch.unsend(c,r.platform_message_id);
   db.prepare("UPDATE outbox SET status='recalled' WHERE id=?").run(r.id);
   done.push(`${r.id.slice(0,8)}：${String(r.body).replace(/\s+/g,' ').slice(0,40)}`);
  }catch(e:any){failed.push(`${r.id.slice(0,8)}：${String(e?.message||e).slice(0,120)}`);}
 }
 if(done.length)event('collab',tr("Recalled {length} messages at {OWNER}’s request.", "应{OWNER}要求撤回了 {length} 条已发消息", {OWNER, length: done.length}),w.space_id,w.task_id);
 return {recalled:done,failed};
}

// Bound the number of messages to stop runaway loops.
const GROUP_SENDS_PER_ROUND=10;
const GROUP_REPEAT_WINDOW_MS=30*60e3;
const GROUP_REPEAT_SHARE=0.7;
const isGroupTarget=(t:any)=>!!t?.chatId&&!t.isPrivate&&!isOwnerDestination(t);
const SENT_TO_CHAT_SQL="SELECT task_id,body,created,origin FROM outbox WHERE json_extract(origin,'$.chatId')=? AND kind IN ('message','result') AND status IN ('sent','pending','sending','unknown') AND created>=? AND (status='sent' OR not_before IS NULL OR not_before<=?) ORDER BY created DESC LIMIT 40";
/** Why this message should not go to that group now (too many this round, or nearly the same as one sent there lately), or null. */
export function groupCrowding(taskId:string,target:any,body:string,repeatOk=false):string|null{
 const round:any=db.prepare("SELECT COUNT(*) n FROM outbox WHERE task_id=? AND kind='message' AND json_extract(origin,'$.chatId')=? AND created>=coalesce((SELECT MAX(created) FROM events WHERE task_id=? AND kind='running'),'')").get(taskId,target.chatId,taskId);
 if(round.n>=GROUP_SENDS_PER_ROUND)return tr("This group has received {GROUP_SENDS_PER_ROUND} messages this turn. Put any remaining details in the final answer or message the owner privately with to=owner.", "这一轮已经往这个群发了 {GROUP_SENDS_PER_ROUND} 条，没有再发：群里只发结论，其余写进最终结果（或私信本人 to=owner）", {GROUP_SENDS_PER_ROUND});
 const since=new Date(Date.now()-GROUP_REPEAT_WINDOW_MS).toISOString();
 const mine=bigramSet(body);
 if(repeatOk||mine.size<8)return null;
 for(const r of db.prepare(SENT_TO_CHAT_SQL).all(target.chatId,since,now()) as any[]){
  if(!sameReplyTarget(target,JSON.parse(r.origin)))continue;
  if(overlapShare(mine,bigramSet(r.body))>=GROUP_REPEAT_SHARE){
   const mins=Math.max(1,Math.round((Date.now()-Date.parse(r.created))/60e3));
   return tr("Similar to a message sent {mins} minutes ago. Send only new information or use repeat=true for an intentional repeat.", "和 {mins} 分钟前发到这个群的一条几乎一样，还没发：确实要再发（每天格式相同的报告、更正后重发）就加 repeat=true 再调用一次；否则只发新的部分", {mins});
  }
 }
 return null;
}

export function messagesRoutes(broker: FastifyInstance) {
 broker.post('/inbox',async(req:any)=>tracked(worker(req),inbox,req.body));
 broker.post('/schedule',async(req:any,reply)=>scheduleWake(req,reply));
 broker.post('/send',async(req:any,reply)=>sendMessage(req,reply));
 broker.post('/unsend',async(req:any,reply)=>unsendMessages(req,reply));
 broker.post('/transfer',async(req:any,reply)=>transferMessage(req,reply));
 broker.post('/image',async(req:any,reply)=>readImage(req,reply));
}
