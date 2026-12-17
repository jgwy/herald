// The owner's side of a chat: token and usage reports, trivial messages (greetings and acks get a reaction, not a
// run), owner commands (/状态, /成员办事, /新会话, /批准 …) and deciding a waiting request (decide).
// Part of the collab facade (collab.ts).
import {channelOf} from '../channel.ts';
import {db, getSetting, event, now, collabSettings, rotateSession} from '../store.ts';
import {allHarnesses, harnessDown, harnessOf, harnessOrder, limitedUntil, mainHarness} from '../harness.ts';
import {statusLines} from '../extensions.ts';
import {AGENT, OWNER, profile, localTime} from '../profile.mjs';
import {setMemberWork} from '../access/index.ts';
import {DAY_MS, sessionBase} from './chats.ts';
import {enqueue, esc} from './outbound.ts';
// ---- Usage ----

// All tokens of one run: new input, cache writes, cache reads and output.
const runTokens=(t:any)=>(t.input_tokens||0)+(t.cache_creation_input_tokens||0)+(t.cache_read_input_tokens||0)+(t.output_tokens||0);
const cents=(usd:number)=>Math.round(usd*100)/100;
// Claude Code reports per-run usage; the subscription's remaining quota itself is only visible on claude.ai.
export function tokenStats(sinceIso:string){
 let runs=0,input=0,cacheWrite=0,cacheRead=0,output=0,usd=0,maxContext=0;
 for(const r of db.prepare("SELECT usage FROM tasks WHERE usage IS NOT NULL AND updated>=?").all(sinceIso) as any[]){
  try{
   const u=JSON.parse(r.usage),t=u.total||{};
   runs++;
   input+=t.input_tokens||0;
   cacheWrite+=t.cache_creation_input_tokens||0;
   cacheRead+=t.cache_read_input_tokens||0;
   output+=t.output_tokens||0;
   usd+=Number(u.costUsd)||0;
   maxContext=Math.max(maxContext,u.contextTokens||0);
  }catch{}
 }
 return {runs,input,cacheWrite,cacheRead,output,total:input+cacheWrite+cacheRead+output,apiEquivalentUsd:cents(usd),maxContext};
}
const USAGE_NOTES=[
 'tokens 含缓存读取；cacheRead 按 API 价约为新输入的 1/10',
 'apiEquivalentUsd 是按 API 价折算的参考值；Claude Code 走订阅，不按 token 计费',
 '订阅剩余额度无法在服务器读取，需在 claude.ai 设置 → 用量查看',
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
   const kind=JSON.parse(r.origin||'{}').implicit?'旁听':r.mode;
   for(const [map,key] of [[byDay,day],[bySpace,`${r.space_id}/${kind}`]] as any){
    const b=map[key]??={runs:0,tokens:0,output:0,cacheRead:0,usd:0};
    b.runs++;
    b.tokens+=n;
    b.output+=t.output_tokens||0;
    b.cacheRead+=t.cache_read_input_tokens||0;
    b.usd=cents(b.usd+(Number(u.costUsd)||0));
   }
  }catch{}
 }
 return {days,since,total,byDay,bySpace,notes:USAGE_NOTES};
}

// ---- Trivial messages ----

// Greetings, thanks, praise and plain acknowledgements get a reaction, not a model run. trivialKind says which:
// 'ack' (收到/好的/ok: Feishu reacts Get) or 'social' (greetings, thanks, praise: 红心眼), null when it needs a reply.
const ACK='ok|okay|好的?|好嘞|好滴|行|可以|收到|了解|明白|知道了|嗯+|哦+|噢+|\\+1|get|gotit|roger|没问题';
const SOCIAL=`你好|您好|hi|hello|hey|嗨|哈喽|在吗|在不在|在么|早|早上好|早安|午安|晚上好|晚安|谢谢|谢啦|多谢|感谢|辛苦了?|thanks|thankyou|thx|ty|哈+|赞|好赞|牛|牛逼|nb|厉害|666|太?棒了?|真棒|好棒|优秀|太强了?|绝了|爱了|nice|great|awesome|cool|啊|呀|啦|了|你|${esc(AGENT.toLowerCase())}`;
const ACK_RX=new RegExp(`^(?:${ACK})+$`);
const SOCIAL_RX=new RegExp(`^(?:${SOCIAL}|${ACK})+$`);
// The last six SOCIAL entries (啊 呀 啦 了 你 and the agent's name) are fillers: a message of fillers alone is not social.
const SOCIAL_WORD=new RegExp(SOCIAL.split('|').slice(0,-6).join('|'));
// Another agent's acknowledgement or status line (「收到。我独立复核…约15分钟回结论。」): it starts with an ack word,
// asks nothing and brings no material (results, links, code, errors). Such lines from a bot @-ing Herald started costly
// tasks that ended [静默]; they get the ack reaction instead. Anything with a question or something to look at still runs.
const AGENT_ACK_START=/^(?:收到|好的|明白|了解|知悉|已收到|ok|okay|roger|got it)[。！!，,：:\s]/i;
const AGENT_ASKS=/[？?]|吗|呢|是否|能否|可否|请|麻烦|帮(?:我|忙)|需要你|你来|你看|你现在|咱们|来[，,]/;
const AGENT_MATERIAL=/https?:\/\/|```|`[^`]+`|\d+\/\d+|报错|失败|根因|原因是|结论[：:]|结果[：:]|发现|附件|更正|我定|决定|[一二三][、.]|①/;
const AGENT_ACK_MAX=500;
function agentStatusLine(text:string){
 const t=text.replace(/<at[^>]*>[^<]*<\/at>/g,'').replace(/^(?:\s*@\S+)+/,'').trim();
 if(!t||t.length>AGENT_ACK_MAX)return false;
 return AGENT_ACK_START.test(t)&&!AGENT_ASKS.test(t)&&!AGENT_MATERIAL.test(t);
}
export function trivialKind(text:string,fromAgent=false):'ack'|'social'|null{
 if(fromAgent&&agentStatusLine(text))return 'ack';
 const names=collabSettings().aliases.map((a:string)=>a.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
 const t=text
  // Stickers and placeholders carry nothing to answer: QQ face tags, an empty message, a bare [表情]/[图片] marker
  // (12-14: 169 overheard rounds in three days, many of them on these alone).
  .replace(/<faceType=[^>]*>/g,'')
  .replace(/\[(空消息|表情|动画表情|贴纸|sticker)\]/gi,'')
  .replace(/@\S+/g,'')
  .replace(names?new RegExp(names,'gi'):/$^/,'')
  .replace(/[\s，。！!？?~～、,.\u{1F300}-\u{1FAFF}☀-➿]/gu,'')
  .toLowerCase();
 if(!t.length)return 'social';
 if(ACK_RX.test(t))return 'ack';
 return SOCIAL_RX.test(t)&&SOCIAL_WORD.test(t)?'social':null;
}
export const trivial=(text:string)=>!!trivialKind(text);
export function markHandled(rowId:string,how:string){db.prepare('UPDATE chat_messages SET handled=? WHERE id=?').run(how,rowId);}

// ---- Owner commands and approvals ----

// One harness in the /状态 line: its label, whether it is the main one, and why it is unavailable.
function harnessLabel(id:string,main:string){
 const h=harnessOf(id)!,r=h.ready(),d=harnessDown(id),l=limitedUntil(id);
 const state=!r.ok?`（${r.reason||'未配置'}）`:d?'（key 被拒，已停用）':l?`（额度用完，${localTime(l).slice(11,16)} 恢复）`:'';
 return `${h.label}${id===main?'（主）':''}${state}`;
}
function statusReport(){
 const counts=Object.fromEntries((db.prepare("SELECT status,COUNT(*) n FROM tasks GROUP BY status").all() as any[]).map(r=>[r.status,r.n]));
 const today:any=db.prepare("SELECT COUNT(*) n FROM tasks WHERE created>=?").get(new Date(Date.now()-DAY_MS).toISOString());
 const pending:any=db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE addressed=1 AND task_id IS NULL AND handled IS NULL AND created>=?")
  .get(new Date(Date.now()-DAY_MS).toISOString());
 // Harnesses in the owner's order (the main one first), then what each reports about itself (usage, quota).
 const main=mainHarness();
 const harnessLine=harnessOrder().map(id=>harnessLabel(id,main)).join(' → ');
 const harnessExtras=allHarnesses().flatMap(h=>h.statusLines?.()||[]).map(l=>'\n- '+l).join('');
 const extensionExtras=statusLines().map(l=>'\n- '+l).join('');
 const dashboard=String(getSetting('publicUrl',profile.publicUrl)).replace(/\/+$/,'');
 const waiting=(counts.blocked||0)+(counts.awaiting_approval||0);
 return [
  `${AGENT} 状态`,
  `- 执行器：${harnessLine}`,
  `- 任务：执行中 ${counts.running||0}，排队 ${counts.queued||0}，定时唤醒 ${counts.scheduled||0}，待处理 ${waiting}；近 24 小时新建 ${today.n}`,
  `- 近 24 小时未接单的呼叫：${pending.n}${harnessExtras}${extensionExtras}`,
  `看板：${dashboard}`,
 ].join('\n');
}
function memberWorkCommand(arg:string,ctx:{space:string,origin:any}){
 const on=!/^(关|off|关闭|停)/.test(arg);
 const chat=/本群|群/.test(arg)&&ctx.origin.chatId;
 setMemberWork(chat?'chat':'space',chat?ctx.origin.chatId:ctx.space,on);
 if(on)return `已开启：${chat?'本群':'这个公司所有群'}的成员找 ${AGENT} 办事会直接做（飞书文档、表格、消息等），不再逐条等你批准；代码推送、付费资源和对外提交仍需你批准。关闭：/成员办事 关`;
 return `已关闭${chat?'本群':'这个公司'}的成员办事授权，成员的修改类请求重新需要你批准。`;
}
function decisionCommand(head:string,arg:string,space:string){
 const t=findPending(space,arg);
 if(!t)return arg?'没有找到对应的待批准请求。':'当前没有唯一的待批准请求，请附上任务 ID 前几位。';
 decide(t,head==='/批准');
 return head==='/批准'?`已批准：${t.title}`:`已拒绝：${t.title}`;
}
// Owner commands answered by the control service itself, without spending model turns.
export function ownerCommand(command:string,ctx:{space:string,origin:any,sessionBase:string}){
 const [head,...rest]=command.trim().split(/\s+/);
 const arg=rest.join(' ');
 if(['/状态','/用量','/usage','/status'].includes(head))return statusReport();
 if(head==='/成员办事')return memberWorkCommand(arg,ctx);
 if(head==='/新会话'||head==='/reset'){
  rotateSession(ctx.sessionBase);
  return '已为此会话开启新上下文；历史记录与资料保留，可按需检索。';
 }
 if(head==='/批准'||head==='/拒绝')return decisionCommand(head,arg,ctx.space);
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
export function decide(t:any,approve:boolean){
 if(approve){
  // ownerApproved: he approved this very request (not a standing member-work grant), so it may write out like his own work.
  db.prepare("UPDATE tasks SET status='queued',approved=?,origin=json_set(origin,'$.ownerApproved',json('true'),'$.delegated',json('false')),updated=? WHERE id=?").run(now(),now(),t.id);
  event('approval','本人已批准任务',t.space_id,t.id);
  approvedHook?.();
 }else{
  db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id=?").run(now(),t.id);
  event('task','本人已拒绝请求',t.space_id,t.id);
 }
 const origin=JSON.parse(t.origin);
 // Only an approval is announced where the request was made. A refusal posted in a group embarrassed both sides
 // (owner 12-17); the request just isn't done.
 if(approve&&channelOf(origin.platform)&&!origin.isPrivate&&origin.chatId){
  enqueue(origin,`${OWNER}已批准，开始处理。`,{taskId:null,kind:'notice'});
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
  ||/^\s*(?:批准|同意|通过|拒绝|驳回|不同意|不批准|approve|reject|deny)/i.test(t)||/(?:^|[^0-9a-f])#?[0-9a-f]{6,8}(?:$|[^0-9a-f])/i.test(t);
};
export const approvalWords=/^(批准|同意|可以|ok|好|行|approve|yes)[。!！]*$/i;
export const rejectWords=/^(拒绝|不行|不批准|否|no|reject)[。!！]*$/i;
