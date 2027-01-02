import {localeForOrigin, localeForTask, withLocale, t as tr, translate} from '../i18n/server.ts';
import {answeredOrigin,taskOrigin as origin} from '../access/authority.ts';
// Owner inbox routing, question/request announcements, request expiry sweep, and answer handling.
// Split out from core/broker/desk.ts (which re-exports everything here).
import {db, event, now} from '../store.ts';
import {enqueue, spaceOwnerDestination} from '../conversation/collab.ts';
import {spaceInit} from '../tasks/scheduler.ts';
import {grantRequest} from '../access/grants.ts';
import {decisionNotice,noticeTaskTitle,taskLink} from '../conversation/decision-notice.ts';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const short = (s: any, n: number) => {
 const t = String(s ?? '').replace(/\s+/g, ' ').trim();
 return t.length > n ? t.slice(0, n) + '…' : t;
};

/** Who changed a value, for the event log: the owner, or the primary workspace member whose task it is (runtime sets configBy). */
export const changedBy = (w: any) => w?.task?.configBy ? tr("Member {first} ", "成员 {first} ", {first: w.task.configBy}) : tr("Owner", "本人");

export function ownerInbox(company?: {space: string, kind: string, config: any} | null) {
 return spaceOwnerDestination(company?.space,company?.kind);
}

export function ownerInboxFor(task: any) {
 const o=origin(task);
 return spaceOwnerDestination(task?.space_id||o?.configSpace,o?.platform);
}

/** An explicit workspace never silently redirects to a different bot or an ambiguous match. */
export function ownerInboxVia(via: string) {
 const want = String(via || '').trim();
 if (!want) return null;
 const spaces=db.prepare('SELECT id,name FROM spaces WHERE id=? OR instr(name,?)>0').all(want,want) as {id:string;name:string}[];
 const exact=spaces.find(s=>s.id===want);
 const named=spaces.filter(s=>s.name===want);
 const space=exact?.id||(named.length===1?named[0]:spaces.length===1?spaces[0]:null)?.id;
 if(!space)return null;
 const dest=spaceOwnerDestination(space);
 return dest?.configSpace===space?dest:null;
}

/** A task's blocking question (herald-tool question) also goes to the owner's chat; replying to it answers it. */
export function announceQuestion(task: any, questionId: string, body: any) {
 const to = ownerInboxFor(task);
 const locale = localeForOrigin(to);
 const text = typeof body === 'string' ? body : String(body?.question || body?.text || '');
 const url=taskLink(task.id);
 const instructions = origin(task).test ? translate(locale, "Question {questionId}. You can answer on the task page.", "问题编号 {questionId}，可在任务详情中作答。", {questionId}) : translate(locale, "Reply to this message to continue the task.", "直接回复本条即可继续。");
 const question=text.trim() || translate(locale,'Open the task to review the question.','请打开任务查看问题。');
 const limit=url?360:2500;
 const preview=question.length>limit ? short(question,limit) : question;
 const options=Array.isArray(body?.options) ? body.options.filter((item:unknown)=>typeof item==='string' && item.trim()).slice(0,8) : [];
 const choices=options.map((item:string)=>'• '+short(item,100)).join('\n');
 const context=short(noticeTaskTitle(task.title,origin(task),locale),60);
 const message=[preview,choices,context && context!==preview ? translate(locale,'Task: {context}','任务：{context}',{context}) : '',question.length>limit || options.length ? url : '',instructions].filter(Boolean).join('\n');
 return enqueue(to,message,{taskId:task.id,kind:'ask',ref:questionId});
}

/** Only the text approved for this destination may appear in the preview. */
export function announceRequest(taskId: string, who: string, where: string, text: string, fallback?: {space: string, kind: string, config: any} | null, brief?:{impact?:string;recommendation?:string}) {
 const to = ownerInbox(fallback);
 if (!to) return;
 const {body,rich}=withLocale(localeForOrigin(to),()=>decisionNotice({
  kind:'approval',taskId,ref:taskId,source:who+' · '+where,text,impact:brief?.impact,recommendation:brief?.recommendation,
 }));
 enqueue(to,body,{taskId, kind:'approval',ref:taskId,rich});
}

/** A work request one of the owner's standing grants covers starts at once instead of waiting for him (grants.ts);
 *  returns the grant's name, or '' when none covers it (then announce it as before). */
export async function startGranted(taskId: string, space: string) {
 const g = grantRequest(taskId);
 if (!g) return '';
 event('approval', tr("Approved under standing grant “{name}”.", "按预先授权「{name}」直接批准了请求", {name: g.name}), space, taskId);
 await spaceInit(space);
 return g.name;
}

// Expire undecided requests two days after the first notice. Leave unannounced requests pending.
const REQUEST_EXPIRE_MS = 48 * 3600e3;
const WAITING_REQUESTS_SQL = "SELECT t.*,MIN(o.created) first_notice,COUNT(o.id) notices FROM tasks t JOIN outbox o ON o.task_id=t.id AND o.kind='approval' "
 + "WHERE t.status='awaiting_approval' GROUP BY t.id";
export function sweepRequests() {
 const rows = db.prepare(WAITING_REQUESTS_SQL).all() as any[];
 for (const t of rows) {
  const age = Date.now() - Date.parse(t.first_notice);
  if (age >= REQUEST_EXPIRE_MS) expireRequest(t);
 }
}
function expireRequest(t: any) {
 db.prepare("UPDATE tasks SET status='cancelled',error=?,updated=? WHERE id=? AND status='awaiting_approval'").run(translate(localeForTask(t), "Automatically closed after two days without approval.", "两天内没有得到批准，已自动关闭"), now(), t.id);
 event('task', translate(localeForTask(t), "The request was closed after two days without approval.", "请求两天内没有得到批准，已自动关闭"), t.space_id, t.id);
 const o = origin(t);
 // Only notify the requester of expiry in a direct conversation.
 if (!o.chatId || o.test || o.isOwner || !o.isPrivate) return;
 enqueue(o, translate(localeForOrigin(o,t.space_id), "“{first}” was closed without action. Send the request again if you still need it.", "这项请求暂时没有处理，已关闭：「{first}」。还需要的话请再说一声。", {first: short(t.title, 40)}), {taskId: null, kind: 'notice'});
}

/** An answer provides context only. Approval is a separate decision on a pending request. */
export function recordAnswer(q: {id: string, task_id: string}, answer: string) {
 db.exec('SAVEPOINT question_answer');
 try {
  const result = db.prepare('UPDATE questions SET answer=? WHERE id=? AND task_id=? AND answer IS NULL')
   .run(answer.slice(0, 10000), q.id, q.task_id);
  if (!result.changes) throw fail(tr("This question already has an answer.", "这个问题已经回答过了"), 409);
  const task = db.prepare('SELECT space_id,mode,approved,origin FROM tasks WHERE id=?').get(q.task_id);
  if (!task) throw fail(tr("Task not found.", "任务不存在"), 404);
  db.prepare('UPDATE tasks SET origin=? WHERE id=?').run(JSON.stringify(answeredOrigin(task)), q.task_id);
  db.exec('RELEASE question_answer');
 } catch (err) {
  db.exec('ROLLBACK TO question_answer; RELEASE question_answer');
  throw err;
 }
 event('answer', tr("The owner answered the task question.", "本人已回复任务问题"), null, q.task_id);
}

export function answerQuestion(id: string, answer: string) {
 if (!id) throw fail(tr("Question ID required.", "缺少问题编号"));
 let q: any = db.prepare('SELECT * FROM questions WHERE id=?').get(id);
 if (!q) {
  const matches = db.prepare('SELECT * FROM questions WHERE instr(id,?)=1 LIMIT 2').all(id);
  if (!matches.length) throw fail(tr("Question not found.", "没有这个问题"), 404);
  if (matches.length > 1) throw fail(tr("This prefix matches several questions. Enter more characters.", "前缀对应多个问题，请多给几位"), 409);
  q = matches[0];
 }
 recordAnswer(q, answer);
 return q;
}
