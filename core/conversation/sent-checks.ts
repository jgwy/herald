// Checks of what a task says against what it already did: alreadySent (a final answer repeating its own messages),
// bigramSet / overlapShare (near-repeat measure), unbackedClaims ("已发到群里" with nothing sent). Part of the collab
// facade (collab.ts).
import {db,now} from '../store.ts';
import {DAY_MS} from './chats.ts';
export const bigramSet=(s:string)=>bigrams(s);
export const overlapShare=(a:Set<string>,b:Set<string>)=>a.size?sharedShare(a,b):0;
export const bigrams=(s:string)=>{
 const t=s.replace(/<at[^>]*>[^<]*<\/at>/g,'').replace(/[\s\p{P}\p{S}]/gu,'').toLowerCase(),out=new Set<string>();
 for(let i=0;i<t.length-1;i++)out.add(t.slice(i,i+2));
 return out;
};
// A final answer that only says what this task already put there: "已发到群里", "见附件" after a substantial message, a
// link or a file.
const TOLD=/^[^\n]{0,60}?(?:已经?|都)[^。！\n]{0,40}?(?:发到|发在|发给|发进|私发|私信|贴到|贴在|作为附件|放在附件|见附件|见上)/;
// Detect reports of an already delivered reply by destination or explicit recipient.
const TOLD_REPLY=/^[^\n]{0,60}?(?:我(?:已经?|刚刚?)?|已经?|刚刚?)(?:在[^。！\n]{0,20}?(?:群|话题|私聊|线程|频道)[^。！\n]{0,8}?(?:回复|答复|回了|回(?![收忆归传滚退填到溯顾应答复])|说明|解释|澄清|发了?|发出|补上|补充|告知|提醒|通知|更正|更新|补发|同步|汇报)|(?:提醒|通知|转告|更正|更新|补发|同步|汇报|回复|答复|告知|说明)了?(?:群里|本群|大家|各位)|(?:完成|做好|搞定|处理完|改好)并(?:发送到|发到|送至|贴到|发在|传到|发|贴|传)(?:到|在|进)?了?(?:群|话题|本群))/;
const TOLD_DIRECT_REPLY=/^[^\n]{0,30}?(?:已经?|刚刚?)(?:直接|正式)?(?:回复|答复|告知|提醒|通知|回了?)了?([^。！，,的\n]{1,15}?)[：:，,]/;
const TOLD_EN=/^\s*(?:i(?:’ve|'ve| have)?\s+)?(?:already |just )?(?:replied|responded|posted|sent|forwarded|shared|notified)\b[^.!?\n]{0,65}\b(?:in|to|with) (?:the |this |your )?(?:group(?: chat)?|thread|channel|chat|dm|everyone)\b/i;
const REPORT_MAX=600;
const SUBSTANTIAL_BODY=150;
export const MIN_COMPARED_BIGRAMS=10;
const REPEAT_SHARE=0.6;
// Share of a's bigrams that also occur in b.
export function sharedShare(a:Set<string>,b:Set<string>){
 let n=0;
 for(const x of a)if(b.has(x))n++;
 return n/a.size;
}
const SENT_MESSAGES_SQL="SELECT body,attachments,origin FROM outbox WHERE task_id=? AND kind='message' "
 +"AND status IN ('sent','pending','sending','unknown') AND (status='sent' OR not_before IS NULL OR not_before<=?)";
// An unrelated DM, a sibling thread or another bot cannot acknowledge this request.
export function sameReplyTarget(a:any,b:any){
 if(!a||!b||a.appId!==b.appId||a.platform!==b.platform||!!a.isPrivate!==!!b.isPrivate)return false;
 // Direct messages may be addressed by open ID before a chat ID is known.
 if(a.isPrivate&&(!a.chatId||!b.chatId)){
  const recipient=(x:any)=>x.openId||x.senderId;
  return !!recipient(a)&&recipient(a)===recipient(b);
 }
 const to=(x:any)=>x.chatId||x.openId||x.senderId;
 if(!to(a)||to(a)!==to(b))return false;
 if(a.threadId||b.threadId)return a.threadId===b.threadId;
 if(a.inThread||b.inThread)return !!a.inThread===!!b.inThread&&!!a.messageId&&a.messageId===b.messageId;
 return true;
}

export function alreadySent(taskId:string,origin:any,text:string):string|null{
 const where=(o:any)=>o?.chatId||o?.openId||o?.senderId||'';
 const here=where(origin);
 if(!here)return null;
 const rows=db.prepare(SENT_MESSAGES_SQL).all(taskId,now()) as any[];
 const sent=rows.filter(r=>{try{return sameReplyTarget(origin,JSON.parse(r.origin));}catch{return false;}});
 if(!sent.length)return null;
 const a=bigrams(text);
 // Most of the answer already in one earlier message = said twice (a summary after progress updates stays below 0.6).
 if(a.size>=MIN_COMPARED_BIGRAMS){
  for(const r of sent)if(sharedShare(a,bigrams(r.body))>=REPEAT_SHARE)return '和本任务已发的消息重复';
 }
 if(text.length>REPORT_MAX)return null;
 if(TOLD_REPLY.test(text)||TOLD_EN.test(text))return '只是在说已经发过的内容';
 const dm=text.match(TOLD_DIRECT_REPLY);
 const delivered=sent.some(r=>r.attachments||/https?:\/\//.test(r.body)||r.body.length>=SUBSTANTIAL_BODY);
 if(dm){
  const target=dm[1].trim(),asker=String(origin?.senderName||'').trim();
  if(delivered||(asker&&target.includes(asker)))return '只是在说已经发过的内容';
 }
 return delivered&&TOLD.test(text)?'只是在说已经发过的内容':null;
}

// A final answer that says something was done in chat (已发到群里 / 已私信 / 已登记给…批准 / 已经告诉…) when nothing of
// the kind was sent is held for the owner like a leak. Kept loose on purpose: anything sent from this chat or session in
// the last day counts (answers lean on earlier turns and on sibling tasks), and a claim about an issue, MR or document is
// not checked (those writes happen outside the outbox).
const CLAIM_WINDOW_MS=DAY_MS;
const descriptions = new Map([
 ['已发到群里','posting to the group'],['已私信','sending a direct message'],
 ['已提交批准','requesting approval'],['已经告诉','notifying the recipient'],['已放行','granting access'],
]);
export function claimDescription(reason:string) {
 const match=/^说「([^」]+)」但没有对应的发送或登记记录$/.exec(reason);
 const action=match && descriptions.get(match[1]);
 return action ? 'no record of '+action : reason;
}
// Stable labels shared by policy checks and localized delivery notices.
const CLAIMS:[string,RegExp][]=[
 ['已发到群里',/^\s*(?:i(?:’ve|'ve| have)? )?(?:just |already )?(?:sent|posted|forwarded|shared)\b[^.!?\n]{0,60}\b(?:to|in|with) (?:the |this |your )?(?:group|channel)\b/i],
 ['已私信',/\bi(?:’ve|'ve| have)? (?:already |just )?(?:sent (?:you |them )?(?:a )?(?:dm|direct message)|messaged (?:you|them) privately|dm(?:ed|'d|’d) (?:you|them))\b/i],
 ['已提交批准',/\bi(?:’ve|'ve| have)? (?:already |just )?(?:submitted|requested|sent)\b[^.!?\n]{0,50}\bapproval\b/i],
 ['已经告诉',/\bi(?:’ve|'ve| have)? (?:already |just )?(?:told|notified|informed) (?:you|them|everyone)\b/i],
 ['已放行',/\bi(?:’ve|'ve| have)? (?:already |just )?(?:granted|enabled) (?:a )?(?:write access|outbound access|egress|standing grant)\b/i],
 ['已发到群里',/已(?:经)?(?:都)?(?:发|贴|转发?|放)(?:到|在|进)了?(?:这个|本|那个)?群|已在群里(?:发|回|答复|更正|说)/],
 ['已私信',/已(?:经)?(?:私信|私聊|私发)|已(?:经)?(?:单独)?(?:发|转)给?(?:你|他|她)?的?私聊/],
 ['已提交批准',/已(?:经)?(?:登记|提交)给?[^。！？\n]{0,10}(?:批准|审批)|已登记(?:给|了)|已(?:经)?提交了?(?:申请|请求)/],
 ['已经告诉',/已(?:经)?(?:告诉|转告|告知|知会)/],
 // A claim of newly granted access requires a recorded authorization action.
 ['已放行',/(?:写权限|出站(?:写)?权限|预先授权|外部提交)[^。！？\n]{0,12}(?:已经?|已)(?:放行|开通|开启|打开|生效)|已(?:经)?(?:放行|开通|开启)了?(?:写权限|预先授权|出站)/],
];
const ELSEWHERE=/\b(?:email|document|meeting|calendar|spreadsheet|tracker|repository|server|account|workspace)\b|issue|\bMR\b|\bPR\b|merge|评论|comment|邮件|文档|卡片?|git(?:lab|hub)|多维表格|表格|飞书|云盘|知识库|wiki|bitable|base|后台|协作者|仓库|服务器|账号|空间|webhook|链接分享/i;
const CLAIM_TASKS_SQL="SELECT id FROM tasks WHERE id=? OR (session_key IS NOT NULL AND session_key=?) "
 +"OR (json_extract(origin,'$.chatId')=? AND updated>?)";
const CLAIM_SENT_SQL="SELECT origin,kind FROM outbox WHERE task_id=? AND kind!='notice' AND status IN ('sent','pending','sending','unknown')";
const CLAIM_REQUEST_SQL="SELECT 1 FROM events WHERE task_id=? AND message IN ('新请求等待本人批准','New request awaiting owner approval.') "
 +"UNION SELECT 1 FROM op_approvals WHERE task_id=? UNION SELECT 1 FROM outbox WHERE task_id=? AND kind IN ('question','approval') LIMIT 1";
// The sentences of the text that make each claim, skipping those about writes outside chat.
function claimsIn(text:string){
 const sentences=text.replace(/<at[^>]*>[^<]*<\/at>/g,'').split(/[。！？!?\n]+/);
 const out=new Set<string>();
 for(const sentence of sentences){
  if(ELSEWHERE.test(sentence))continue;
  for(const [label,rx] of CLAIMS)if(rx.test(sentence))out.add(label);
 }
 return out;
}
const RECENT_GRANT_SQL="SELECT 1 FROM events WHERE kind='auth' AND created>? AND (message LIKE '%授权%' OR message LIKE '%放行%' OR message LIKE '%开启%' OR message LIKE '%权限%' OR message LIKE '%access granted%' OR message LIKE '%permission granted%' OR message LIKE '%enabled%') LIMIT 1";
// What this task, its session and its chat actually did in the window: sends to groups, to private chats, requests.
function claimEvidence(task:any){
 const origin=JSON.parse(task.origin||'{}');
 const since=new Date(Date.now()-CLAIM_WINDOW_MS).toISOString();
 const ids=(db.prepare(CLAIM_TASKS_SQL).all(task.id,task.session_key||null,origin.chatId||null,since) as any[]).map(r=>r.id);
 const seen={group:false,private:false,any:false,request:false,auth:false};
 for(const id of ids){
  for(const r of db.prepare(CLAIM_SENT_SQL).all(id) as any[]){
   const o=JSON.parse(r.origin||'{}');
   seen.any=true;
   if(o.chatId&&!o.isPrivate)seen.group=true;
   if(o.isPrivate||o.ownerDM||o.privateOnly)seen.private=true;
  }
  if(db.prepare(CLAIM_REQUEST_SQL).get(id,id,id))seen.request=true;
  if(db.prepare("SELECT 1 FROM events WHERE task_id=? AND kind='auth' LIMIT 1").get(id))seen.auth=true;
 }
 // An owner grant from another interface in the same time window also qualifies.
 if(!seen.auth&&db.prepare(RECENT_GRANT_SQL).get(since))seen.auth=true;
 return seen;
}
export function unbackedClaims(task:any,text:string):string[]{
 const claims=claimsIn(text);
 if(!claims.size)return [];
 const seen=claimEvidence(task);
 const backed:Record<string,boolean>={'已发到群里':seen.group,'已私信':seen.private,'已提交批准':seen.request,'已经告诉':seen.any||seen.request,'已放行':seen.auth};
 return [...claims].filter(c=>!backed[c]).map(c=>`说「${c}」但没有对应的发送或登记记录`);
}
