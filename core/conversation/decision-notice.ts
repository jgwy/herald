// A preview is presentation only. The original task, operation fingerprint and
// outbox reference remain the source of truth for the owner's decision.
import {t,translate,type Locale} from '../i18n/context.ts';
import type {RichMessage} from '../channel.ts';
import {profile} from '../profile.mjs';
import {modules} from '../modules.ts';

const short=(text:string,n:number)=>{
 const line=text.replace(/\s+/g,' ').trim();
 return line.length>n ? line.slice(0,n-1)+'…' : line;
};

export function taskLink(taskId:string) {
 if (!modules.dashboard) return;
 const url=URL.parse(String(profile.publicUrl));
 if (!url || url.protocol!=='https:' || url.username || url.password) return;
 url.search='';
 url.hash='/tasks/'+encodeURIComponent(taskId);
 return url.href;
}

/** Web thread titles can contain the first line of a member's private prompt. */
export function noticeTaskTitle(title:string,origin:any,locale:Locale) {
 return origin?.platform==='web'&&origin.webThread ? translate(locale,'Web conversation','网页对话') : title;
}

export function decisionNotice(input:{
 kind:'approval'|'opapproval'; taskId:string; ref:string; source:string; text:string;
 impact?:string; recommendation?:string;
}): {body:string;rich:RichMessage} {
 const op=input.kind==='opapproval';
 const code=op?input.ref:input.ref.slice(0,8);
 const source=short(input.source,95);
 const text=input.text.trim();
 const action=short(text.split('\n',1)[0],94);
 const details=text!==action;
 const url=taskLink(input.taskId);
 const impact=typeof input.impact==='string' && short(input.impact,120);
 const suggestion=typeof input.recommendation==='string' && short(input.recommendation,100);
 const lines=[
  impact ? t('Expected impact: {impact}','预计影响：{impact}',{impact}) : '',
  suggestion ? t('Suggestion: {suggestion}','建议：{suggestion}',{suggestion}) : '',
  op ? t('Approval allows this operation once.','批准仅放行本次操作。')
     : t('Approval starts this task. Rejection cancels it.','批准后开始执行，拒绝后取消该任务。'),
 ].filter(Boolean);
 const note=op
  ? t('Reply “approve {code}” or “reject {code}”.','回复「批准 {code}」或「拒绝 {code}」。',{code})
  : t('Reply “approve” or “reject” to this message. Task {code}', '回复本条「批准」或「拒绝」。任务 {code}',{code});
 const excerpt=url && !op && text.length>1500 ? text.slice(0,1500)+t('\n… Open the task to review the rest.','\n… 其余内容请查看任务详情。') : text;
 const preview=op || text.length<=280 ? excerpt : short(text,280);
 const review=!url && !op && text.length>280
  ? t('Review the full request in your signed-in client before approving. Task ID: {id}',
      '请先在登录后的客户端核对完整请求再决定。任务编号 {id}',{id:input.taskId}) : '';
 const title=action || t('Review this request','请查看这项请求');
 const rich:RichMessage={
  title, tone:'decide', subtitle:source, tag:op?t('One operation','单次操作'):t('Work request','工作请求'),
  lines, note,
  ...(details && {more:{title:t('Review details','展开核对详情'),lines:[excerpt]}}),
  ...(url && {links:[{label:t('Open task','查看任务'),url}]}),
 };
 const body=[source,preview,...lines,review,url].filter(Boolean).join('\n')+'\n\n'+note;
 return {body,rich};
}
