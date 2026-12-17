// Checks of what a task says against what it already did: alreadySent (a final answer repeating its own messages),
// bigramSet / overlapShare (near-repeat measure), unbackedClaims ("已发到群里" with nothing sent). Part of the collab
// facade (collab.ts).
import {db} from '../store.ts';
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
// A report of the reply it already sent (12-17: four "已在主群回复某某：…" / "我已在话题中正式回复某某" posted after the
// real replies and recalled at the owner's request). Anchored to a place or a "回复某某：" so a real answer that merely
// says 已确认 / 都没回复 is not taken for one.
const TOLD_REPLY=/^[^\n]{0,60}?已经?(?:在[^。！\n]{0,20}?(?:群|话题|私聊|线程|频道)[^。！\n]{0,8}?(?:回复|答复|回了|告知)|(?:直接|正式)?(?:回复|答复|告知)了?[^。！，,的\n]{1,15}?[：:])/;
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
 +"AND status IN ('sent','pending','unknown')";
export function alreadySent(taskId:string,origin:any,text:string):string|null{
 const where=(o:any)=>o?.chatId||o?.openId||o?.senderId||'';
 const here=where(origin);
 if(!here)return null;
 const rows=db.prepare(SENT_MESSAGES_SQL).all(taskId) as any[];
 const sent=rows.filter(r=>{try{return where(JSON.parse(r.origin))===here;}catch{return false;}});
 if(!sent.length)return null;
 const a=bigrams(text);
 // Most of the answer already in one earlier message = said twice (a summary after progress updates stays below 0.6).
 if(a.size>=MIN_COMPARED_BIGRAMS){
  for(const r of sent)if(sharedShare(a,bigrams(r.body))>=REPEAT_SHARE)return '和本任务已发的消息重复';
 }
 if(text.length>REPORT_MAX)return null;
 if(TOLD_REPLY.test(text))return '只是在说已经发过的内容';
 const delivered=sent.some(r=>r.attachments||/https?:\/\//.test(r.body)||r.body.length>=SUBSTANTIAL_BODY);
 return delivered&&TOLD.test(text)?'只是在说已经发过的内容':null;
}

// A final answer that says something was done in chat (已发到群里 / 已私信 / 已登记给…批准 / 已经告诉…) when nothing of
// the kind was sent is held for the owner like a leak. Kept loose on purpose: anything sent from this chat or session in
// the last day counts (answers lean on earlier turns and on sibling tasks), and a claim about an issue, MR or document is
// not checked (those writes happen outside the outbox).
const CLAIM_WINDOW_MS=DAY_MS;
const CLAIMS:[string,RegExp][]=[
 ['已发到群里',/已(?:经)?(?:都)?(?:发|贴|转发?|放)(?:到|在|进)了?(?:这个|本|那个)?群|已在群里(?:发|回|答复|更正|说)/],
 ['已私信',/已(?:经)?(?:私信|私聊|私发)|已(?:经)?(?:单独)?(?:发|转)给?(?:你|他|她)?的?私聊/],
 ['已提交批准',/已(?:经)?(?:登记|提交)给?[^。！？\n]{0,10}(?:批准|审批)|已登记(?:给|了)|已(?:经)?提交了?(?:申请|请求)/],
 ['已经告诉',/已(?:经)?(?:告诉|转告|告知|知会)/],
 // 12-17, a company group: "授权post" → the model answered "写权限已经放行" in one model call, with no grant made; the answers kept
 // going by paste. A claim to have granted, opened or switched on something needs an 'auth' record of this task.
 ['已放行',/(?:权限|写权限|授权|出站|写入)[^。！？\n]{0,12}(?:已经?|已)(?:放行|开通|开启|打开|生效|加好|加上)|已(?:经)?(?:放行|开通|开启)了?(?:写|权限|授权|出站)/],
];
const ELSEWHERE=/issue|\bMR\b|\bPR\b|merge|评论|comment|邮件|文档|卡片?|git(?:lab|hub)/i;
const CLAIM_TASKS_SQL="SELECT id FROM tasks WHERE id=? OR (session_key IS NOT NULL AND session_key=?) "
 +"OR (json_extract(origin,'$.chatId')=? AND updated>?)";
const CLAIM_SENT_SQL="SELECT origin,kind FROM outbox WHERE task_id=? AND kind!='notice' AND status IN ('sent','pending','sending','unknown')";
const CLAIM_REQUEST_SQL="SELECT 1 FROM events WHERE task_id=? AND message='新请求等待本人批准' "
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
const RECENT_GRANT_SQL="SELECT 1 FROM events WHERE kind='auth' AND created>? AND (message LIKE '%授权%' OR message LIKE '%放行%' OR message LIKE '%开启%' OR message LIKE '%权限%') LIMIT 1";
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
 // A grant or permission the owner gave elsewhere (his private chat, the dashboard) in the window backs it too: the
 // answer may only be passing it on (code audit 12-17).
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
