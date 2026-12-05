// Files and images that belong to a request, downloaded into the task's /session/downloads before it starts:
// - the triggering message itself and the message it quotes (as before);
// - what the same sender posted in the same chat (same topic thread, if the request is in one) in the 10 minutes before
//   the request, unless another task already took it: people often send a .pptx/.pdf/screenshot first and then
//   "@Herald 梳理需求，做个 demo" — a task that never opens that file builds the wrong thing.
// Each task's attachments are recorded (task_attachments), which also claims the earlier messages for this task, and
// buildPrompt (conversation.ts) tells the task about them in its 【附件】 note. How files are fetched is the channel's
// (Channel.preload): Feishu by message resource keys, QQ by URLs on the message, WeChat by media keys.
import {db} from '../store.ts';
import {channelOf} from '../channel.ts';

db.exec('CREATE TABLE IF NOT EXISTS task_attachments(task_id TEXT NOT NULL,message_id TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,name TEXT,path TEXT,earlier INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL,PRIMARY KEY(task_id,key)); CREATE INDEX IF NOT EXISTS task_attachments_message ON task_attachments(message_id)');
export const EARLIER_MS=10*60e3;

/** Same sender, same chat (and thread), the 10 minutes before the request, not handled by another task. */
export function earlierMessages(t:any,row:any){
 const since=new Date(Date.parse(row.created)-EARLIER_MS).toISOString(),thread=row.thread_id||null;
 return db.prepare(`SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND sender_id=? AND message_id!=? AND created<=? AND created>=?
  AND ${thread?'thread_id=?':"(thread_id IS NULL OR thread_id='')"} AND (task_id IS NULL OR task_id=?)
  AND NOT EXISTS (SELECT 1 FROM task_attachments a WHERE a.message_id=chat_messages.message_id AND a.task_id!=?)
  AND (text LIKE '%img\\_v%' ESCAPE '\\' OR text LIKE '%file\\_v%' ESCAPE '\\') ORDER BY created DESC LIMIT 8`)
  .all(row.app_id,row.chat_id,row.sender_id,row.message_id,row.created,since,...(thread?[thread]:[]),t.id,t.id) as any[];
}

/** Downloads the request's attachments; returns the images (handed to the executor as images). */
/** Downloads the request's attachments through its channel (Channel.preload); returns the images (handed to the
 *  harness as images). */
export async function preloadAttachments(t:any,origin:any,home:string):Promise<string[]>{
 return (await channelOf(origin.platform)?.preload?.(t,origin,home))||[];
}
/** The 【附件】 note for a task's prompt: files that came with the request, and what was sent just before it. */
export function attachmentNote(t:any){
 let rows:any[]=[];try{rows=db.prepare('SELECT * FROM task_attachments WHERE task_id=? ORDER BY earlier,created').all(t.id) as any[];}catch{return '';}
 if(!rows.length)return '';
 const show=(x:any)=>x.path?`${x.path}${x.name?`（原名 ${x.name}）`:''}`:`${x.name||x.key}（下载失败：消息 ${x.message_id}，key ${x.key}，可用 lark im +messages-resources-download --type ${x.kind} 再试）`;
 const own=rows.filter(x=>!x.earlier&&x.kind==='file'),before=rows.filter(x=>x.earlier);
 const lines=[own.length?`这条消息（或它引用的消息）带的文件：${own.map(show).join('、')}`:'',before.length?`发起人在你被 @ 之前 ${EARLIER_MS/60e3} 分钟内在这里发的文件/图片：${before.map(show).join('、')}`:''].filter(Boolean);
 if(!lines.length)return '';
 return `【附件】${lines.join('\n')}\n这些就是这次请求的材料：先打开读完（pptx/docx/xlsx/pdf 用 python 或对应 skill 提取文字和图片，图片用 view_image），再按它们做；与请求明显无关的忽略。`;
}
