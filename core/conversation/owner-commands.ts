// The owner's side of a chat: token and usage reports, trivial messages (greetings and acks get a reaction, not a
// run), owner commands (/状态, /新会话, /批准 …) and deciding a waiting request (decide).
// Part of the collab facade (collab.ts).
import {t as tr, getLocale, translate, localeForOrigin} from '../i18n/server.ts';
import {channelOf} from '../channel.ts';
import {db, getSetting, event, now, collabSettings, rotateSession} from '../store.ts';
import {transitionTask} from '../tasks/fsm.ts';
import {allHarnesses, harnessDown, harnessOf, harnessOrder, limitedUntil, mainHarness} from '../harness.ts';
import {statusLines} from '../extensions.ts';
import {AGENT, OWNER, profile, localTime} from '../profile.mjs';
import {DAY_MS, sessionBase} from './chats.ts';
import {enqueue, esc} from './outbound.ts';
import {cacheHitRate, cacheReadOf, cacheWriteOf, realAnthropicCostUsd} from '../usage-model.ts';
// ---- Usage ----

// All tokens of one run: new input, cache writes, cache reads and output.
const runTokens=(t:any)=>(t.input_tokens||0)+cacheWriteOf(t)+cacheReadOf(t)+(t.output_tokens||0);
const cents=(usd:number)=>Math.round(usd*100)/100;
// Per-run usage normalized across harnesses (Claude Code, Antigravity, ...); cache_read_tokens / cached_tokens are both counted.
export function tokenStats(sinceIso:string){
 let runs=0,input=0,cacheWrite=0,cacheRead=0,output=0,usd=0,maxContext=0;
 for(const r of db.prepare("SELECT executor,usage FROM tasks WHERE usage IS NOT NULL AND updated>=?").all(sinceIso) as any[]){
  try{
   const u=JSON.parse(r.usage),t=u.total||{};
   runs++;
   input+=t.input_tokens||0;
   cacheWrite+=cacheWriteOf(t);
   cacheRead+=cacheReadOf(t);
   output+=t.output_tokens||0;
   usd+=realAnthropicCostUsd(r.executor||'claude-code',Number(u.costUsd)||0,u.model);
   maxContext=Math.max(maxContext,u.contextTokens||0);
  }catch{}
 }
 return {runs,input,cacheWrite,cacheRead,output,total:input+cacheWrite+cacheRead+output,cacheHitRate:cacheHitRate(input,cacheWrite,cacheRead),apiEquivalentUsd:cents(usd),maxContext};
}
const usageNotes=()=>[
 tr('Token counts include cache reads. Cache reads cost roughly one tenth of fresh input at API rates.','tokens 含缓存读取；cacheRead 按 API 价约为新输入的 1/10'),
 tr('apiEquivalentUsd estimates API costs. Claude Code uses a subscription.','apiEquivalentUsd 是按 API 价折算的参考值；Claude Code 走订阅，不按 token 计费'),
 tr('Check Settings → Usage on claude.ai for your remaining subscription quota.','订阅剩余额度无法在服务器读取，需在 claude.ai 设置 → 用量查看'),
];
// Detailed usage for the usage tool: totals, per day (local time) and per space/mode.
export function usageReport(days:number){
 const since=new Date(Date.now()-days*DAY_MS).toISOString();
 const total=tokenStats(since);
 const byDay:any={},bySpace:any={};
 const rows=db.prepare("SELECT space_id,mode,executor,origin,usage,updated FROM tasks WHERE usage IS NOT NULL AND updated>=?").all(since) as any[];
 for(const r of rows){
  try{
   const u=JSON.parse(r.usage),t=u.total||{};
   const n=runTokens(t);
   const day=localTime(r.updated,10);
   const kind=JSON.parse(r.origin||'{}').implicit?tr('Listening','旁听'):r.mode;
   for(const [map,key] of [[byDay,day],[bySpace,`${r.space_id}/${kind}`]] as any){
    const b=map[key]??={runs:0,tokens:0,output:0,cacheRead:0,usd:0};
    b.runs++;
    b.tokens+=n;
    b.output+=t.output_tokens||0;
    b.cacheRead+=cacheReadOf(t);
    b.usd=cents(b.usd+realAnthropicCostUsd(r.executor||'claude-code',Number(u.costUsd)||0,u.model));
   }
  }catch{}
 }
 return {days,since,total,byDay,bySpace,notes:usageNotes()};
}

// ---- Trivial messages ----

// Greetings, thanks, praise and plain acknowledgements get a reaction, not a model run. trivialKind says which:
// 'ack' (收到/好的/ok: Feishu reacts Get) or 'social' (greetings, thanks, praise: 红心眼), null when it needs a reply.
const ACK='ok|okay|understood|noted|noproblem|好的?|好嘞|好滴|行|可以|收到|了解|明白|知道了|嗯+|哦+|噢+|\\+1|get|gotit|roger|没问题';
const SOCIAL=`你好|您好|hi|hello|hey|goodmorning|goodafternoon|goodevening|goodnight|嗨|哈喽|在吗|在不在|在么|早|早上好|早安|午安|晚上好|晚安|谢谢|谢啦|多谢|感谢|辛苦了?|thanks|thankyou|thx|ty|哈+|赞|好赞|牛|牛逼|nb|厉害|666|太?棒了?|真棒|好棒|优秀|太强了?|绝了|爱了|nice|great|awesome|cool|啊|呀|啦|了|你|${esc(AGENT.toLowerCase())}`;
const ACK_RX=new RegExp(`^(?:${ACK})+$`);
const SOCIAL_RX=new RegExp(`^(?:${SOCIAL}|${ACK})+$`);
// The last six SOCIAL entries (啊 呀 啦 了 你 and the agent's name) are fillers: a message of fillers alone is not social.
const SOCIAL_WORD=new RegExp(SOCIAL.split('|').slice(0,-6).join('|'));
// Another agent's acknowledgement, thank-you, or ready/standing-by line: starts with an ack/thanks verb
// (optionally after a brief self-identification prefix), asks nothing and brings no substantive material
// (links, code blocks, errors, blockers, findings, decisions). Such lines from a bot @-ing Herald get an ack
// reaction instead of spawning a task that triggers multi-agent polite ping-pong.
const AGENT_SELF_PREFIX=/^[\p{L}\p{N}_.-]{1,20}(?:[（(][^）)]{1,20}[）)])?\s*(?:侧|这边)?\s*/u;
const AGENT_ACK_START=/^(?:(?:收到|好的|明白|知悉|已收到|感谢|多谢|谢谢|已就位|已承接|已登记|已同步收到)|了解(?=$|[。！!，,：:；;\s])|(?:ok|okay|roger|got it|thanks|thank you|acknowledged)(?=$|[\s.,!:;，。！：；]))/i;
const AGENT_ASKS=/[？?]|吗|呢|是否|能否|可否|请|麻烦|帮(?:我|忙)|需要你|你来|你看|你现在|咱们|来[，,]|\b(?:please|could you|can you|would you|help me|need you)\b/i;
const AGENT_MATERIAL=/https?:\/\/|```|\d+\/\d+|报错|失败|根因|原因是|(?<!(?:感谢|多谢|谢谢)[^，。；！？\n]{0,12})拦截|\bHOLD\b|\bP[01]\b|纠偏|发现|补丁|覆盖|撤回|分歧|结论|结果|附件|更正|拍板|我定|决定|[一二三][、.]|①|\b(?:failed|error|failure|results?|findings?|attachment|correction|decided|diff|sha-?256)\b/i;
const AGENT_ACK_MAX=350;
function agentStatusLine(text:string){
 const t=text.replace(/<at[^>]*>[^<]*<\/at>/g,' ').replace(/^(?:\s*@+\S+)+/,'').trim();
 if(!t||t.length>AGENT_ACK_MAX)return false;
 if(AGENT_ASKS.test(t)||AGENT_MATERIAL.test(t))return false;
 if(AGENT_ACK_START.test(t))return true;
 const withoutSelf=t.replace(AGENT_SELF_PREFIX,'');
 return withoutSelf!==t&&AGENT_ACK_START.test(withoutSelf);
}
export function trivialKind(text:string,fromAgent=false):'ack'|'social'|null{
 if(fromAgent&&agentStatusLine(text))return 'ack';
 // A bare mention asks for a response to the preceding message.
 if(!fromAgent&&/@\S/.test(text)&&!text.replace(/@\S+/g,'').trim())return null;
 const names=collabSettings().aliases.map((a:string)=>a.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
 const t=text
  // Ignore stickers and empty attachment placeholders.
  .replace(/<faceType=[^>]*>/g,'')
  .replace(/\[(空消息|表情|动画表情|贴纸|sticker|empty message|emoji)\]/gi,'')
  .replace(/@\S+/g,'')
  .replace(names?new RegExp(names,'gi'):/$^/,'')
  .replace(/[\s，。！!？?~～、,.\u{1F300}-\u{1FAFF}☀-➿]/gu,'')
  .toLowerCase();
 if(!t.length)return 'social';
 if(ACK_RX.test(t))return 'ack';
 return SOCIAL_RX.test(t)&&SOCIAL_WORD.test(t)?'social':null;
}
export const trivial=(text:string)=>!!trivialKind(text);
export function markHandled(rowId:string,how:string){
 if(how==='denied'){
  db.prepare("UPDATE chat_messages SET handled='denied',text='',mentions='[]',addressed=0,implicit=0,for_owner=0 WHERE id=?").run(rowId);
 }else db.prepare('UPDATE chat_messages SET handled=? WHERE id=?').run(how,rowId);
}

// ---- Owner commands and approvals ----

// One harness in the /状态 line: its label, whether it is the main one, and why it is unavailable.
function harnessLabel(id:string,main:string){
 const h=harnessOf(id)!,r=h.ready(),d=harnessDown(id),l=limitedUntil(id);
 if(getLocale()==='en'){
  const state=!r.ok?' ('+(r.reason||'not configured')+')':d?' (key rejected, disabled)':l?' (quota resets at '+localTime(l).slice(11,16)+')':'';
  return h.label+(id===main?' (primary)':'')+state;
 }
 const state=!r.ok?`（${r.reason||'未配置'}）`:d?'（key 被拒，已停用）':l?`（额度用完，${localTime(l).slice(11,16)} 恢复）`:'';
 return `${h.label}${id===main?'（主）':''}${state}`;
}
function statusReport(excludeId?:string){
 const counts=Object.fromEntries((db.prepare("SELECT status,COUNT(*) n FROM tasks GROUP BY status").all() as any[]).map(r=>[r.status,r.n]));
 const since=new Date(Date.now()-DAY_MS).toISOString();
 const today:any=db.prepare("SELECT COUNT(*) n FROM tasks WHERE created>=?").get(since);
 const pending:any=excludeId
  ? db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE addressed=1 AND task_id IS NULL AND handled IS NULL AND created>=? AND id<>?").get(since,excludeId)
  : db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE addressed=1 AND task_id IS NULL AND handled IS NULL AND created>=?").get(since);
 // Harnesses in the owner's order (the main one first), then what each reports about itself (usage, quota).
 const main=mainHarness();
 const harnessLine=harnessOrder().map(id=>harnessLabel(id,main)).join(' → ');
 const harnessExtras=allHarnesses().flatMap(h=>h.statusLines?.()||[]).map(l=>'\n- '+l).join('');
 const extensionExtras=statusLines().map(l=>'\n- '+l).join('');
 const dashboard=String(getSetting('publicUrl',profile.publicUrl)).replace(/\/+$/,'');
 const waiting=(counts.blocked||0)+(counts.awaiting_approval||0);
 if(getLocale()==='en')return [
  AGENT+' status',
  '- Executors: '+harnessLine,
  '- Tasks: '+(counts.running||0)+' running, '+(counts.queued||0)+' queued, '+(counts.scheduled||0)+' scheduled, '+waiting+' pending. Created in the last 24 hours: '+today.n,
  '- Unanswered requests in the last 24 hours: '+pending.n+harnessExtras+extensionExtras,
  'Dashboard: '+dashboard,
 ].join('\n');
 return [
  `${AGENT} 状态`,
  `- 执行器：${harnessLine}`,
  `- 任务：执行中 ${counts.running||0}，排队 ${counts.queued||0}，定时唤醒 ${counts.scheduled||0}，待处理 ${waiting}；近 24 小时新建 ${today.n}`,
  `- 近 24 小时未接单的呼叫：${pending.n}${harnessExtras}${extensionExtras}`,
  `看板：${dashboard}`,
 ].join('\n');
}
function decisionCommand(approve:boolean,arg:string,space:string){
 const t=findPending(space,arg);
 if(!t)return arg?tr('No matching request is awaiting approval.','没有找到对应的待批准请求。'):tr('Please include the first few characters of the task ID to identify a pending request.','当前没有唯一的待批准请求，请附上任务 ID 前几位。');
 decide(t,approve);
 if(getLocale()==='en')return (approve?'Approved: ':'Rejected: ')+t.title;
 return approve?`已批准：${t.title}`:`已拒绝：${t.title}`;
}
const EMERGENCY_STOP_RE=/^\/(?:stop|停|急停|停止)(?:\s+([\s\S]*))?$/i;
export function stripLeadingMention(text:string){
 return String(text||'').replace(/^(?:\s*<at[^>]*>[^<]*<\/at>\s*|\s*@\S+\s+)+/g,'').trim();
}
export function isEmergencyStopCommand(text:string){
 return EMERGENCY_STOP_RE.test(stripLeadingMention(text));
}
type StopTaskHook=(id:string,fromStatus:string)=>Promise<void>|void;
let stopTaskHook:StopTaskHook|null=null;
export function onStopTask(fn:StopTaskHook|null){stopTaskHook=fn;}
export type StopScope={
 all:boolean;
 chatId?:string|null;
 appId?:string|null;
 platform?:string|null;
 threadId?:string|null;
};
type StopContext={space:string;origin:any;cancelPending?:(scope:StopScope)=>number};
function stopCommand(arg:string,ctx:StopContext){
 const trimmed=arg.trim();
 const includeScheduled=/^(?:all\s+--scheduled|all!|--all|全部含定时|全部！)$/i.test(trimmed);
 const allActive=includeScheduled||/^(?:all|全部)$/i.test(trimmed);
 const filter=!allActive&&trimmed?trimmed.toLowerCase():'';
 const {chatId,appId,platform,threadId,isPrivate}=ctx.origin||{};
 const scope={all:allActive,chatId,appId,platform,threadId};
 const statuses=includeScheduled||filter?"'running','queued','scheduled'":"'running','queued'";
 const rows=db.prepare(`SELECT id,space_id,title,status,attempts,origin FROM tasks WHERE status IN (${statuses}) ORDER BY created DESC`).all();
 const stopped:{id:string;title:string;from:string;space:string}[]=[];
 const reason=tr('Stopped by owner emergency command.','本人通过急停指令终止');
 let cancelledOutbox=0;
 db.exec('SAVEPOINT emergency_stop');
 try{
  const revoke=db.prepare('DELETE FROM worker_tokens WHERE task_id=?');
  const messages=db.prepare("UPDATE outbox SET status='cancelled',error=? WHERE task_id=? AND status='pending'");
  const notices=db.prepare('DELETE FROM task_notices WHERE delivered IS NULL AND (task_id=? OR from_task=?)');
  for(const row of rows){
   const id=String(row.id),space=String(row.space_id),title=String(row.title||'');
   let origin;
   try{origin=JSON.parse(String(row.origin))||{};}catch{origin={};}
   const same=!!chatId&&origin.chatId===chatId&&(!appId||origin.appId===appId)
    &&(!platform||origin.platform===platform)&&(!threadId||origin.threadId===threadId);
   if(filter&&!id.toLowerCase().startsWith(filter)&&!title.toLowerCase().includes(filter))continue;
   if(!allActive){
    const wide=!chatId||(filter&&isPrivate);
    if(wide?(ctx.space!=='private'&&space!==ctx.space):!same)continue;
   }
   const moved=transitionTask(id,'cancelled',{
    from:row.status as 'running'|'queued'|'scheduled',expectedAttempts:Number(row.attempts),publish:false,
    set:{error:reason},
   });
   if(!moved.ok)continue;
   revoke.run(id);
   cancelledOutbox+=Number(messages.run(reason,id).changes);
   notices.run(id,id);
   // A workspace DM may stop other workspaces, but only the supervisor DM can list their titles.
   const visible=same||(isPrivate&&(ctx.space==='private'||ctx.space===space));
   stopped.push({id,space,from:moved.from,title:visible?(title.replace(/\s+/g,' ').trim().slice(0,60)||tr('Untitled task','未命名任务')):''});
  }
  // Also catch messages already detached from a finished turn. Preserve
  // scheduled work unless the owner explicitly included it in the stop.
  if(!filter&&(allActive||chatId)){
   const extra=db.prepare(`UPDATE outbox SET status='cancelled',error=?
    WHERE status='pending' AND kind IN ('message','result','progress')
    AND (? OR NOT EXISTS(SELECT 1 FROM tasks t WHERE t.id=outbox.task_id AND t.status='scheduled'))
    AND (? OR (json_valid(origin) AND json_extract(origin,'$.chatId')=?
     AND (? IS NULL OR json_extract(origin,'$.appId')=?)
     AND (? IS NULL OR json_extract(origin,'$.platform')=?)
     AND (? IS NULL OR json_extract(origin,'$.threadId')=?)))`)
    .run(reason,+includeScheduled,+allActive,chatId??null,appId??null,appId??null,platform??null,platform??null,threadId??null,threadId??null);
   cancelledOutbox+=Number(extra.changes);
  }
  db.exec('RELEASE emergency_stop');
 }catch(error){
  db.exec('ROLLBACK TO emergency_stop; RELEASE emergency_stop');
  throw error;
 }
 const cancelledBuffered=!filter?(ctx.cancelPending?.(scope)||0):0;
 for(const item of stopped){
  event('task',tr('Emergency stop by owner.','本人通过急停指令终止任务'),item.space,item.id);
  try{void Promise.resolve(stopTaskHook?.(item.id,item.from)).catch(()=>{});}catch{}
 }

 if(!stopped.length&&!cancelledOutbox&&!cancelledBuffered){
  if(filter)return tr('No running, queued, or scheduled task matched “{filter}”.','没有找到匹配「{filter}」的进行中或定时任务。',{filter:trimmed});
  if(!allActive&&isPrivate){
   const elsewhere:any=db.prepare("SELECT COUNT(*) n FROM tasks WHERE status IN ('running','queued')").get();
   if(elsewhere?.n>0){
    return tr(
     'No running or queued tasks in this conversation ({n} active elsewhere; send “/stop all” to stop everything).',
     '当前对话没有运行中或排队中的任务（其他对话另有 {n} 个进行中，发「/stop all」可全局急停）。',
     {n:elsewhere.n},
    );
   }
  }
  return tr('No running or queued tasks to stop.','当前没有运行中或排队中的任务。');
 }

 const lines:string[]=[];
 if(stopped.length){
  lines.push(tr('Emergency stop complete ({n}):','已急停 {n} 个任务：',{n:stopped.length}));
  const visible=stopped.filter(item=>item.title);
  for(const item of visible.slice(0,5))lines.push(`- ${item.title}`);
  if(visible.length>5)lines.push(tr('…and {more} more.','……等共 {more} 个。',{more:visible.length-5}));
 }else{
  lines.push(tr('Emergency stop complete.','已执行急停。'));
 }
 if(cancelledOutbox>0)lines.push(tr('Intercepted {n} pending outbound message(s).','已拦截 {n} 条待发送消息。',{n:cancelledOutbox}));
 if(cancelledBuffered>0)lines.push(tr('Cancelled {n} buffered message(s) before task creation.','已取消 {n} 条尚未建单的待发指令。',{n:cancelledBuffered}));
 return lines.join('\n');
}
// Owner commands answered by the control service itself, without spending model turns.
export function ownerCommand(
 command:string,
 ctx:StopContext&{sessionBase:string,messageRowId?:string},
){
 const clean=stripLeadingMention(command);
 const stopMatch=clean.match(EMERGENCY_STOP_RE);
 if(stopMatch)return stopCommand(stopMatch[1]||'',ctx);
 const [commandName,...rest]=clean.split(/\s+/);
 const head=commandName.toLowerCase();
 const arg=rest.join(' ');
 if(['/状态','/用量','/usage','/status'].includes(head))return statusReport(ctx.messageRowId);
 if(head==='/新会话'||head==='/reset'||head==='/new'){
  rotateSession(ctx.sessionBase);
  return tr('Started a fresh context. Your history and documents remain available.','已为此会话开启新上下文；历史记录与资料保留，可按需检索。');
 }
 if(['/批准','/拒绝','/approve','/reject'].includes(head))return decisionCommand(head==='/批准'||head==='/approve',arg,ctx.space);
 return null;
}
function findPending(space:string,prefix:string){
 const rows=db.prepare("SELECT * FROM tasks WHERE status='awaiting_approval' AND (space_id=? OR ?='private') ORDER BY created DESC")
  .all(space,space) as any[];
 const hits=prefix?rows.filter(t=>t.id.startsWith(prefix.toLowerCase())):rows;
 return hits.length===1?hits[0]:null;
}
// The scheduler registers itself so an approved task starts at once.
let approvedHook:(()=>void)|null=null;
export function onApproved(fn:()=>void){approvedHook=fn;}
/** The owner's explicit approval applies to this request only. Legacy paused requests
 * without a grant need this same transition, never a generic resume. */
export function approveRequest(id: string, approvedBy: string) {
 const ts = now();
 const changed = db.prepare(`UPDATE tasks SET status='queued',approved=?,updated=?,error='',
  origin=json_set(origin,'$.ownerApproved',json('true'),'$.approvedBy',?,'$.delegated',json('false'))
  WHERE id=? AND (status='awaiting_approval' OR (status IN ('paused','blocked') AND approved IS NULL))`)
  .run(ts, ts, approvedBy, id);
 if (!changed.changes) throw Object.assign(new Error(tr('This task is no longer awaiting approval.','任务不再等待批准')), {statusCode: 409});
}
export function decide(t:any,approve:boolean,approvedBy='owner'){
 if(approve){
  approveRequest(t.id, approvedBy);
  event('approval',tr('The owner approved the task.','本人已批准任务'),t.space_id,t.id);
  approvedHook?.();
 }else{
  const changed = db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id=? AND status='awaiting_approval'").run(now(),t.id);
  if (!changed.changes) throw Object.assign(new Error(tr('This task is no longer awaiting approval.','任务不再等待批准')), {statusCode:409});
  event('task',tr('The owner rejected the request.','本人已拒绝请求'),t.space_id,t.id);
 }
 const origin=JSON.parse(t.origin);
 // Announce approvals in the original chat with a concise summary of what was approved. Keep refusals private.
 if(approve&&channelOf(origin.platform)&&!origin.isPrivate&&origin.chatId){
  const title=String(t.title||'').replace(/\s+/g,' ').trim().slice(0,80);
  const msg=title
   ? translate(localeForOrigin(origin,t.space_id),'{owner} approved “{title}”. Work is starting.','{owner}已批准「{title}」，开始处理。',{owner:OWNER,title})
   : translate(localeForOrigin(origin,t.space_id),'{owner} approved this request. Work is starting.','{owner}已批准，开始处理。',{owner:OWNER});
  enqueue(origin,msg,{taskId:null,kind:'notice'});
 }
}
export const APPROVAL_CODE = /^(批准|同意|通过|ok|approve|approved|yes|拒绝|不同意|驳回|reject|rejected|deny|no)\s*#?([0-9a-f]{6})\s*[。.!！]?$/i;
export const APPROVAL_QUOTED = /^(批准|同意|通过|可以|ok|好|approve|approved|yes|拒绝|不同意|驳回|不行|reject|rejected|deny|no)\s*[。.!！]?$/i;
export const DECIDE_PLAIN = /^(批准|同意|拒绝|驳回|approve|reject)\s*[。.!！]?$/i;
export const DECIDE_TASK = /^(批准|同意|拒绝|驳回|approve|reject)\s*#?([0-9a-f]{8})\s*[。.!！]?$/i;
/** Text that, sent as the owner, would decide an approval: never allowed as a card's reply button (a tap sends it as him). */
export const decidesApproval=(text:string)=>{
 const t=text.trim();
 return [APPROVAL_CODE,APPROVAL_QUOTED,DECIDE_PLAIN,DECIDE_TASK,approvalWords,rejectWords].some(rx=>rx.test(t))
  ||/^\s*\/?(?:批准|同意|通过|拒绝|驳回|不同意|不批准|approve|reject|deny)/i.test(t)||/(?:^|[^0-9a-f])#?[0-9a-f]{6,8}(?:$|[^0-9a-f])/i.test(t);
};
export const approvalWords=/^(批准|同意|可以|ok|好|行|approve|yes)[。!！]*$/i;
export const rejectWords=/^(拒绝|不行|不批准|否|no|reject)[。!！]*$/i;
