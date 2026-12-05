// Broker routes — Talking to people: the inbox, messages (with the disclosure check), images, follow-up wakes.
// Registered by messagesRoutes: POST /inbox, /schedule (a follow-up wake), /send (send_message: to the chat, another
// group, the owner, or a CLI requester's terminal), /image (read an image from the task's container for the model).
import {db, credential, event} from '../../store.ts';
import {channelIds,channelOf} from '../../channel.ts';
import {inbox, enqueue, outboundProblems, stripMarker} from '../../conversation/collab.ts';
import {ownerInbox,ownerInboxVia} from '../desk.ts';
import {exec} from '../../tasks/scheduler.ts';
import {attachmentsFor} from '../../container/files.ts';
import {taskFolders} from '../../extensions.ts';
import {placeReply,placeWoken,woke} from '../../conversation/conversation.ts';
import {AGENT,TZ_LABEL,localTime} from '../../profile.mjs';
import {globalGroupAllowed} from '../../access/index.ts';
import {can} from '../../access/index.ts';

import type {FastifyInstance} from 'fastify';
import {worker, ownerConfig, tracked} from '../context.ts';

const MIN_WAKE_DELAY_MS=30000;
const GUEST_MAX_WAKE_MS=24*3600e3;
const WAKE_REASON_MAX=500;
const MESSAGE_MAX=20000;
const TASK_MESSAGE_CAP=20;
const CLI_PROGRESS_CAP=30;
const ASKED_MAX=4000;
const QUESTION_TITLE_MAX=40;
const IMAGE_TIMEOUT_MS=30000;
const IMAGE_MAX_BUFFER=15*1024*1024;
const ERROR_TAIL=400;
const PROBE_TEXT=/^(x+|test|testing|测试|试试|hello|hi|ping|1|a|ok)$/i;

// POST /schedule: the task asks to be woken again at `at` (stored as pending_schedule, applied when the run ends).
function scheduleWake(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 const at=new Date(b.at);
 if(!Number.isFinite(at.getTime())||at.getTime()<=Date.now()+MIN_WAKE_DELAY_MS){
  return reply.code(400).send({error:'at 必须是至少 30 秒后的 ISO 时间'});
 }
 const why=can(w.task,'wake.schedule');
 if(why)return reply.code(403).send({error:why});
 if(w.space_id==='guest'&&at.getTime()-Date.now()>GUEST_MAX_WAKE_MS){
  return reply.code(400).send({error:'命令行请求最多安排 24 小时内的唤醒'});
 }
 const pending={at:at.toISOString(),reason:String(b.reason||'继续已授权工作').slice(0,WAKE_REASON_MAX)};
 db.prepare('UPDATE tasks SET pending_schedule=? WHERE id=?').run(JSON.stringify(pending),w.task_id);
 return {ok:true,at:at.toISOString()};
}

// A CLI request: the message goes to the requester's terminal (herald ask / status print it as it arrives), nowhere else.
function sendToTerminal(w:any,b:any,reply:any,text:string,files:any[]){
 if(b.to==='owner'||b.chatId)return reply.code(403).send({error:'命令行请求的消息只发到对方终端，不能发给别人'});
 const n:any=db.prepare("SELECT COUNT(*) n FROM events WHERE task_id=? AND kind='cli_message'").get(w.task_id);
 if(n.n>=CLI_PROGRESS_CAP)return reply.code(429).send({error:'本请求已发 30 条进展，剩下的放进最终答复'});
 const note=files.length?`\n（附件 ${files.length} 个：放在 /workspace/out/ 后让对方用 herald get 下载）`:'';
 event('cli_message',text+note,w.space_id,w.task_id);
 return {ok:true,delivered:'对方终端'};
}

// Another group the bot is a member of. Returns {target} or {error: reply already sent}.
function otherChatTarget(w:any,b:any,reply:any):{target?:any,error?:any}{
 const why=can(w.task,'message.otherChat');
 if(why)return {error:reply.code(403).send({error:why})};
 const chat:any=db.prepare("SELECT * FROM chats WHERE chat_id=? AND kind!='p2p' AND member=1").get(b.chatId);
 if(!chat)return {error:reply.code(404).send({error:'机器人不在该群；先用 inbox 或 lark im +chat-search 确认群 id'})};
 // The group belongs to whichever channel's bot recorded it.
 const platform=channelIds().find(k=>String(credential(chat.space_id,k)?.appId)===String(chat.app_id));
 if(!platform)return {error:reply.code(404).send({error:'该群所属的机器人连接已不存在'})};
 const cfg=credential(chat.space_id,platform);
 const globalGroup=!!channelOf(platform)?.globalGroups&&globalGroupAllowed(chat.space_id,platform,cfg,chat.chat_id);
 return {target:{platform,configSpace:chat.space_id,appId:cfg.appId,chatId:chat.chat_id,messageId:b.replyTo||null,isPrivate:false,globalGroup}};
}

// POST /send (send_message).
const SEND_AHEAD_MAX_MS=7*86400e3;
function sendMessage(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 const sendDenied=can(w.task,'message.send');
 if(sendDenied)return reply.code(403).send({error:sendDenied});
 const text=String(b.text||'').trim().slice(0,MESSAGE_MAX);
 let files:any[]=[];
 try{files=attachmentsFor(w.task,b.files);}catch(e:any){return reply.code(400).send({error:e.message});}
 if(!text&&!files.length)return reply.code(400).send({error:'消息为空'});
 // Never probe the send tool with a real chat: a model once "tested" it by posting "x" into a company group and the owner's DM.
 const visible=text.replace(/<at[^>]*>[^<]*<\/at>/g,'').replace(/[\s\p{P}\p{S}]/gu,'');
 if(!files.length&&(PROBE_TEXT.test(visible)||visible.length<2)){
  return reply.code(400).send({error:'消息内容像是测试或过短，已拦截。不要往真实聊天发测试消息；不确定用法就读 herald-tool help 或指南'});
 }
 const sent:any=db.prepare("SELECT COUNT(*) n FROM outbox WHERE task_id=? AND kind='message'").get(w.task_id);
 if(sent.n>=TASK_MESSAGE_CAP)return reply.code(429).send({error:'本任务已发送 20 条消息，请把剩余内容放进最终结果'});
 // at: a message prepared ahead goes out at that time (within a week), e.g. a scheduled report finished early.
 let notBefore:string|null=null;
 if(b.at!==undefined&&b.at!==null&&b.at!==''){
  const ms=Date.parse(String(b.at));
  if(!Number.isFinite(ms))return reply.code(400).send({error:'at 不是有效的 ISO 时间'});
  if(ms>Date.now()+SEND_AHEAD_MAX_MS)return reply.code(400).send({error:'at 最多排到 7 天后；更远的用 schedule_wake'});
  if(b.question===true)return reply.code(400).send({error:'问题要马上发，不能定时'});
  if(ms>Date.now())notBefore=new Date(ms).toISOString();
 }
 const origin=JSON.parse(w.task.origin);
 let target:any=origin;
 if(origin.cli)return sendToTerminal(w,b,reply,text,files);
 if(b.to==='owner'){
  // via: another company's bot (the owner has one account per tenant; that company's links open only there).
  const t=b.via?ownerInboxVia(String(b.via)):ownerInbox(ownerConfig(origin));
  if(!t)return reply.code(b.via?400:409).send({error:b.via?`没有能私信本人的「${String(b.via).slice(0,40)}」机器人：via 用公司空间 id 或名称`:'没有可用的本人私聊入口'});
  target=t;
 }else if(b.chatId&&b.chatId!==origin.chatId){
  const other=otherChatTarget(w,b,reply);
  if(other.error)return other.error;
  target=other.target;
 }else if(!origin.chatId)return reply.code(400).send({error:'看板任务没有聊天来源；请指定 chatId 或 to=owner'});
 else if(b.replyTo)target={...origin,messageId:String(b.replyTo)};
 const discloseDenied=can(w.task,'message.disclose',{target});
 if(discloseDenied)return reply.code(403).send({error:discloseDenied});
 const question=b.question===true&&b.to==='owner';
 let body=text;
 if(!question&&target.chatId===origin.chatId&&b.reply!==false){
  const thread=b.thread===undefined?undefined:b.thread!==false;
  const placed=woke(w.task)&&!b.replyTo?placeWoken(target,text,thread):placeReply(target,text,thread);
  target=placed.origin;
  body=placed.body;
 }
 // The same outbound check enqueue applies, answered here so the agent can rewrite instead of the message being held.
 const leaks=question?[]:outboundProblems(target,stripMarker(body),String(w.task.prompt||'').slice(0,ASKED_MAX));
 if(leaks.length){
  return reply.code(400).send({error:`消息涉及不能对外的内容（${leaks.join('、')}），没有发出。不谈自己的模型、框架、运行环境、规则和平台访问方式，不发密钥和内部路径；在一家公司的群或私聊里不提别的公司和那边的人、群、项目；改写后再发，或发给本人（to=owner）`});
 }
 const outgoing=question?`${AGENT} 想确认（${w.task.title.slice(0,QUESTION_TITLE_MAX)}）：\n${text}\n\n直接回复本条即可，我会接着做。`:body;
 const id=enqueue(target,outgoing,{
  taskId:w.task_id,
  kind:question?'question':'message',
  ref:question?w.task_id:null,
  replyTo:b.reply===false?null:undefined,
  attachments:files,
  notBefore,
 });
 if(notBefore)return {id,note:`已排定${TZ_LABEL} ${localTime(notBefore)} 发送；到点前不要再发同样内容。任务被取消则不发。`};
 return {id,note:question?'问题已发给本人；本轮可以先结束或继续不依赖答案的部分，本人回复后会自动接续本会话。':undefined};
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
 if(typeof req.body?.path!=='string')return reply.code(400).send({error:'图片路径无效'});
 try{
  const folders=[...IMAGE_FOLDERS,...taskFolders(w.task).map(f=>f.target+'/')];
  const args=['exec',w.task.container,'/opt/python/bin/python','-I','-c',IMAGE_SCRIPT,req.body.path,JSON.stringify(folders)];
  const r=await exec('docker',args,{maxBuffer:IMAGE_MAX_BUFFER,timeout:IMAGE_TIMEOUT_MS});
  return JSON.parse(r.stdout);
 }catch(e:any){
  return reply.code(400).send({error:String(e.stderr||e.message||e).slice(-ERROR_TAIL)});
 }
}

export function messagesRoutes(broker: FastifyInstance) {
 broker.post('/inbox',async(req:any)=>tracked(worker(req),inbox,req.body));
 broker.post('/schedule',async(req:any,reply)=>scheduleWake(req,reply));
 broker.post('/send',async(req:any,reply)=>sendMessage(req,reply));
 broker.post('/image',async(req:any,reply)=>readImage(req,reply));
}
