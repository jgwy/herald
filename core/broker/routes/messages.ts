// Broker routes — Talking to people: the inbox, messages (with the disclosure check), images, follow-up wakes.
// Registered by messagesRoutes: POST /inbox, /schedule (a follow-up wake), /send (send_message: to the chat, another
// group, the owner, or a CLI requester's terminal), /image (read an image from the task's container for the model).
import {db, credential, event} from '../../store.ts';
import type {RichMessage} from '../../channel.ts';
import {channelIds,channelOf} from '../../channel.ts';
import {inbox, enqueue, outboundProblems, stripMarker, isOwnerDestination, bigramSet, overlapShare} from '../../conversation/collab.ts';
import {ownerInbox,ownerInboxVia} from '../desk.ts';
import {exec} from '../../tasks/scheduler.ts';
import {attachmentsFor} from '../../container/files.ts';
import {taskFolders} from '../../extensions.ts';
import {placeReply,placeWoken,woke} from '../../conversation/conversation.ts';
import {AGENT,OWNER,TZ_LABEL,localTime} from '../../profile.mjs';
import {ownerSpoke} from '../../access/who.ts';
import {decidesApproval} from '../../conversation/owner-commands.ts';
import {globalGroupAllowed} from '../../access/index.ts';
import {can} from '../../access/index.ts';

import type {FastifyInstance} from 'fastify';
import {worker, ownerConfig, tracked} from '../context.ts';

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
const SEND_AHEAD_MAX_MS=14*86400e3; // owner 12-17 (was 7 days)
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
 // Per round, not per task: a recurring task (a daily report) lives for weeks, and counting its whole life stopped a
 // group's daily report for good once it had sent 20 (12-10). A round starts when its container starts.
 const sent:any=db.prepare(SENT_THIS_ROUND_SQL).get(w.task_id,w.task_id);
 if(sent.n>=TASK_MESSAGE_CAP)return reply.code(429).send({error:`这一轮已发送 ${TASK_MESSAGE_CAP} 条消息，请把剩余内容放进最终结果`});
 // at: a message prepared ahead goes out at that time (within a week), e.g. a scheduled report finished early.
 let notBefore:string|null=null;
 if(b.at!==undefined&&b.at!==null&&b.at!==''){
  const ms=Date.parse(String(b.at));
  if(!Number.isFinite(ms))return reply.code(400).send({error:'at 不是有效的 ISO 时间'});
  if(ms>Date.now()+SEND_AHEAD_MAX_MS)return reply.code(400).send({error:'at 最多排到 14 天后；更远的用 schedule_wake'});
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
 // Groups: a round says what matters in a few messages, and never the same thing twice (12-10/11 under one harness: progress
 // reports, subagents' notes to each other and the same "撤不掉" twice in one group). Any harness; the owner's own chats
 // and private chats are not limited here.
 if(!question&&isGroupTarget(target)){
  const crowd=groupCrowding(w.task_id,target,body,b.repeat===true);
  if(crowd)return reply.code(429).send({error:crowd});
 }
 const outgoing=question?`${AGENT} 想确认（${w.task.title.slice(0,QUESTION_TITLE_MAX)}）：\n${text}\n\n直接回复本条即可，我会接着做。`:body;
 const rich=cardOf(b.card,body);
 const id=enqueue(target,rich?.buttons?.length?`${outgoing}\n\n（回复：${rich.buttons.map(x=>x.label).join(' / ')}）`:outgoing,{
  rich,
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

// Taking back what Herald itself sent, on the owner's word only (12-10: asked to take back a message it had posted in a
// group, it tried the owner's identity, which Feishu refuses unless he admins the group; the bot may delete its own).
// ref: an outbox id prefix (from task_history or a send result); else the newest `count` sent to chatId (default: this
// task's chat).
// No age or count limit of our own (owner 12-17: "撤回自己的消息无限"); the platform may still refuse old ones.
// send_message's card: the same message laid out for people (a card in private chats and the owner's chats; plain
// text elsewhere, with the reply options appended). Buttons reply as the reader.
const CARD_TONES=['info','decide','done','fail','warn'];
const unsafeButton=(l:string)=>l.trim().startsWith('/')||decidesApproval(l);
function cardOf(c:any,body:string):RichMessage|undefined{
 if(!c||typeof c!=='object')return undefined;
 const str=(x:any,n:number)=>typeof x==='string'&&x.trim()?x.trim().slice(0,n):undefined;
 const title=str(c.title,60);
 if(!title)return undefined;
 const list=(x:any)=>Array.isArray(x)?x:[];
 return {
  title,
  tone:CARD_TONES.includes(c.tone)?c.tone:'info',
  headline:str(c.headline,120),
  lines:body.split('\n'),
  fields:list(c.fields).map((f:any)=>({label:str(f?.label,20)||'',value:str(f?.value,200)||''})).filter((f:any)=>f.label&&f.value).slice(0,12),
  links:list(c.links).map((l:any)=>({label:str(l?.label,20)||'',url:str(l?.url,2000)||''})).filter((l:any)=>l.label&&/^https?:\/\//.test(l.url)).slice(0,4),
  // A tap sends exactly the words on the button (nothing hidden behind a harmless label), and never an approval or a
  // command: a model-made card must not be a way to make the owner approve something unseen (code audit 12-17).
  buttons:list(c.buttons).map((x:any)=>str(x?.label,16)||'').filter((l:string)=>l&&!unsafeButton(l)).map((l:string)=>({label:l,reply:l})).slice(0,6),
 };
}

// The current message goes on in another conversation of the same chat (conversation.ts warmSessions): a new task
// in that conversation's session, same asker and approval, so it answers with its own context.
async function transferMessage(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 const origin=JSON.parse(w.task.origin||'{}');
 const prefix=String(b.task||'').trim().toLowerCase().replace(/[^0-9a-f-]/g,'');
 if(prefix.length<6)return reply.code(400).send({error:'task 至少给 6 位编号'});
 const target:any=db.prepare("SELECT id,session_key,title,space_id,origin FROM tasks WHERE id LIKE ? AND space_id=? AND session_key IS NOT NULL ORDER BY updated DESC LIMIT 1")
  .get(prefix+'%',w.task.space_id);
 if(!target||JSON.parse(target.origin||'{}').chatId!==origin.chatId)return reply.code(404).send({error:'同一聊天里没有这个会话'});
 if(target.session_key===w.task.session_key)return reply.code(400).send({error:'就是当前会话，直接回答即可'});
 // No hand-on of a handed-on message (no ping-pong), and never into a conversation sealed for what it read (taint).
 if(origin.transferred)return reply.code(400).send({error:'这条消息已经是转过来的，直接回答'});
 const sealed=db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND coalesce(taint,'[]') NOT IN ('','[]') LIMIT 1").get(target.session_key);
 if(sealed)return reply.code(403).send({error:'那个会话读过不能对这里公开的内容，不能转过去；直接回答'});
 const {taskCreate}=await import('../../tasks/scheduler.ts');
 const id=await taskCreate(w.task.space_id,w.task.title,w.task.prompt,w.task.mode,{...origin,transferred:true},!!w.task.approved,target.session_key);
 db.prepare('UPDATE chat_messages SET task_id=? WHERE task_id=?').run(id,w.task.id);
 event('progress',`已转给会话「${String(target.title).slice(0,40)}」接着处理（${id.slice(0,8)}）`,w.task.space_id,w.task.id);
 return {ok:true,task:id.slice(0,8),note:'已转交；本轮只回「[静默]」'};
}
async function unsendMessages(req:any,reply:any){
 const w=worker(req),b=req.body||{};
 if(!ownerSpoke(w.task))return reply.code(403).send({error:`只有${OWNER}本人的请求能撤回消息`});
 const origin=JSON.parse(w.task.origin||'{}');
 const ref=String(b.ref||'').trim();
 const rows:any[]=ref
  ?db.prepare("SELECT * FROM outbox WHERE id LIKE ? AND status='sent' AND platform_message_id IS NOT NULL").all(ref.replace(/[%_]/g,'')+'%')
  :db.prepare("SELECT * FROM outbox WHERE status='sent' AND platform_message_id IS NOT NULL AND json_extract(origin,'$.chatId')=? ORDER BY created DESC LIMIT ?")
   .all(String(b.chatId||origin.chatId||''),Math.max(1,Number(b.count)||1));
 if(!rows.length)return reply.code(404).send({error:'没找到可撤回的已发消息（本聊天或指定的 ref）'});
 if(rows.length>1&&ref)return reply.code(400).send({error:'ref 对应多条消息，请给更长的前缀'});
 const done:string[]=[],failed:string[]=[];
 for(const r of rows){
  const o=JSON.parse(r.origin||'{}'),ch=channelOf(String(o.platform||''));
  const c=credential(o.configSpace,o.platform);
  if(!ch?.unsend||!c){failed.push(`${r.id.slice(0,8)}：这个平台还不能撤回`);continue;}
  try{
   await ch.unsend(c,r.platform_message_id);
   db.prepare("UPDATE outbox SET status='recalled' WHERE id=?").run(r.id);
   done.push(`${r.id.slice(0,8)}：${String(r.body).replace(/\s+/g,' ').slice(0,40)}`);
  }catch(e:any){failed.push(`${r.id.slice(0,8)}：${String(e?.message||e).slice(0,120)}`);}
 }
 if(done.length)event('collab',`应${OWNER}要求撤回了 ${done.length} 条已发消息`,w.space_id,w.task_id);
 return {recalled:done,failed};
}

// Wide backstops only (owner 12-17): how much to say is the model's call; these stop a runaway loop.
const GROUP_SENDS_PER_ROUND=10;
const GROUP_REPEAT_WINDOW_MS=30*60e3;
const GROUP_REPEAT_SHARE=0.7;
const isGroupTarget=(t:any)=>!!t?.chatId&&!t.isPrivate&&!isOwnerDestination(t);
const SENT_TO_CHAT_SQL="SELECT task_id,body,created FROM outbox WHERE json_extract(origin,'$.chatId')=? AND kind IN ('message','result') AND status IN ('sent','pending','unknown') AND created>=? ORDER BY created DESC LIMIT 40";
/** Why this message should not go to that group now (too many this round, or nearly the same as one sent there lately), or null. */
export function groupCrowding(taskId:string,target:any,body:string,repeatOk=false):string|null{
 const round:any=db.prepare("SELECT COUNT(*) n FROM outbox WHERE task_id=? AND kind='message' AND json_extract(origin,'$.chatId')=? AND created>=coalesce((SELECT MAX(created) FROM events WHERE task_id=? AND kind='running'),'')").get(taskId,target.chatId,taskId);
 if(round.n>=GROUP_SENDS_PER_ROUND)return `这一轮已经往这个群发了 ${GROUP_SENDS_PER_ROUND} 条，没有再发：群里只发结论，其余写进最终结果（或私信本人 to=owner）`;
 const since=new Date(Date.now()-GROUP_REPEAT_WINDOW_MS).toISOString();
 const mine=bigramSet(body);
 if(repeatOk||mine.size<8)return null;
 for(const r of db.prepare(SENT_TO_CHAT_SQL).all(target.chatId,since) as any[]){
  if(overlapShare(mine,bigramSet(r.body))>=GROUP_REPEAT_SHARE){
   const mins=Math.max(1,Math.round((Date.now()-Date.parse(r.created))/60e3));
   return `和 ${mins} 分钟前发到这个群的一条几乎一样，还没发：确实要再发（每天格式相同的报告、更正后重发）就加 repeat=true 再调用一次；否则只发新的部分`;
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
