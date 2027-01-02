// Files and images that belong to a request, downloaded into the task's /session/downloads before it starts:
// - the triggering message itself and the message it quotes (as before);
// - what the same sender posted in the same chat (same topic thread, if the request is in one) in the 10 minutes before
//   the request, unless another task already took it: people often send a .pptx/.pdf/screenshot first and then
//   "@Herald 梳理需求，做个 demo" — a task that never opens that file builds the wrong thing.
// Each task's attachments are recorded (task_attachments), which also claims the earlier messages for this task, and
// buildPrompt (conversation.ts) tells the task about them in its 【附件】 note. How files are fetched is the channel's
// (Channel.preload): Feishu by message resource keys, QQ by URLs on the message, WeChat by media keys.
import {existsSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {getLocale, t as tr} from '../i18n/server.ts';
import {db, root} from '../store.ts';
import {channelOf} from '../channel.ts';
import {readFileIn, sessionHome, writeFileIn} from '../container/files.ts';

db.exec('CREATE TABLE IF NOT EXISTS task_attachments(task_id TEXT NOT NULL,message_id TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,name TEXT,path TEXT,earlier INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL,PRIMARY KEY(task_id,key)); CREATE INDEX IF NOT EXISTS task_attachments_message ON task_attachments(message_id)');
export const EARLIER_MS=10*60e3;

function hasSessionDownloads(t:any){
 try{
  const dir=join(sessionHome(t),'downloads');
  return existsSync(dir)&&readdirSync(dir).some(f=>!f.startsWith('.'));
 }catch{return false;}
}

/** Same sender, same chat (and thread), the 10 minutes before the request, not handled by another task. */
export function earlierMessages(t:any,row:any){
 const since=new Date(Date.parse(row.created)-EARLIER_MS).toISOString(),thread=row.thread_id||null;
 return db.prepare(`SELECT * FROM chat_messages WHERE app_id=? AND chat_id=? AND sender_id=? AND message_id!=? AND handled IS NOT 'denied' AND created<=? AND created>=?
  AND ${thread?'thread_id=?':"(thread_id IS NULL OR thread_id='')"} AND (task_id IS NULL OR task_id=?)
  AND NOT EXISTS (SELECT 1 FROM task_attachments a WHERE a.message_id=chat_messages.message_id AND a.task_id!=?)
  AND (text LIKE '%img\\_v%' ESCAPE '\\' OR text LIKE '%file\\_v%' ESCAPE '\\') ORDER BY created DESC LIMIT 8`)
  .all(row.app_id,row.chat_id,row.sender_id,row.message_id,row.created,since,...(thread?[thread]:[]),t.id,t.id) as any[];
}

export const MAX_WEB_IMAGE_BYTES = 8 * 1024 * 1024;
export const SAFE_UPLOAD_FILE_RE = /^[a-f0-9-]+\.(png|jpg|jpeg|webp|gif)$/;
export const webUploadDir = (spaceId: string) => join(root, 'spaces', spaceId, 'web-uploads');
export const webUploadUrl = (spaceId: string, file: string) => `/api/chat/uploads/${encodeURIComponent(spaceId)}/${file}`;

// Stage only the referenced files in the session, including after a fork or retry. Never use
// an absolute host path from the task record as a source or mount the whole upload directory.
function preloadWebImages(spaceId: string, images: {url: string}[], home: string): string[] {
 const dir = webUploadDir(spaceId);
 return images.map(image => {
  const file = String(image.url).split('/').pop() || '';
  if (!SAFE_UPLOAD_FILE_RE.test(file) || image.url !== webUploadUrl(spaceId, file)) {
   throw new Error(tr('This image belongs to a different workspace.','图片不属于本次对话的空间'));
  }
  const rel = `downloads/${file}`;
  writeFileIn(home, rel, readFileIn([dir], join(dir, file), MAX_WEB_IMAGE_BYTES));
  return `/session/${rel}`;
 });
}

/** Downloads the request's attachments through its channel (Channel.preload); returns the images (handed to the
 *  harness as images). */
export async function preloadAttachments(t:any,origin:any,home:string):Promise<string[]>{
 if ((origin.platform === 'dashboard' || origin.platform === 'web') && origin.webImages?.length) {
  return preloadWebImages(t.space_id, origin.webImages, home);
 }
 return (await channelOf(origin.platform)?.preload?.(t,origin,home))||[];
}
/** The 【附件】 note for a task's prompt: files that came with the request, and what was sent just before it. */
export function attachmentNote(t:any){
 let rows:any[]=[];try{rows=db.prepare('SELECT * FROM task_attachments WHERE task_id=? ORDER BY earlier,created').all(t.id) as any[];}catch{return '';}
 let origin:any={};try{origin=JSON.parse(t.origin||'{}');}catch{}
 const missingRef=!rows.length&&!origin.implicit&&/\[(?:文件|图片|File|Image)(?:\s|\]|：|:)/i.test(String(t.prompt||''))&&!hasSessionDownloads(t);
 if(getLocale()==='en'){
  if(!rows.length)return missingRef?'[Missing attachment] The referenced file or image could not be downloaded. Do not guess its contents. Tell the sender which attachment is missing and ask them to resend it in a DM or mention the bot.':'';
  const lines=rows.filter(x=>x.kind==='file'||x.earlier||!x.path).map(x=>{
   const file=x.path?x.path+(x.name?' (original name: '+x.name+')':''):(x.name||x.key)+' (download failed, message '+x.message_id+', key '+x.key+')';
   return (x.earlier?'Earlier in the conversation: ':'Attached: ')+file;
  });
  if(!lines.length)return '';
  const warn=rows.some(x=>!x.path)?' Do not infer the contents of missing attachments. Explain which files are missing and ask for them again.':'';
  return '[Attachments] '+lines.join('\n')+'\nRead relevant files first. Use Python or a suitable skill for documents, and view_image for images.'+warn;
 }
 if(!rows.length){
  return missingRef?'【附件缺失】原消息提到了文件或图片，但本轮未能下载到本地实体（可能未在群里 @ 机器人、文件过大或链接已过期）。严禁凭文件名猜测或编造附件内容；先直接告诉对方哪份附件未读到，请对方 @ 机器人重发或私聊发送。':'';
 }
 const show=(x:any)=>x.path?`${x.path}${x.name?`（原名 ${x.name}）`:''}`:`${x.name||x.key}（下载失败：消息 ${x.message_id}，key ${x.key}，可用 lark im +messages-resources-download --type ${x.kind} 再试）`;
 const own=rows.filter(x=>!x.earlier&&x.kind==='file'),before=rows.filter(x=>x.earlier);
 const anyMissing=rows.some(x=>!x.path);
 const lines=[own.length?`这条消息（或它引用的消息）带的文件：${own.map(show).join('、')}`:'',before.length?`发起人在你被 @ 之前 ${EARLIER_MS/60e3} 分钟内在这里发的文件/图片：${before.map(show).join('、')}`:''].filter(Boolean);
 if(!lines.length)return '';
 const warn=anyMissing?'\n【附件缺失】上述部分附件下载失败：未读到实体的附件严禁凭文件名猜测或编造内容，请先说明未读到并请对方重发。':'';
 return `【附件】${lines.join('\n')}\n这些就是这次请求的材料：先打开读完（pptx/docx/xlsx/pdf 用 python 或对应 skill 提取文字和图片，图片用 view_image），再按它们做；与请求明显无关的忽略。${warn}`;
}
