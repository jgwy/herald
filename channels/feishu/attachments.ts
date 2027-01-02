// Feishu attachments: image and file keys in the request, the message it quotes and what the same sender posted just
// before; downloaded with lark-cli (as the owner's user where possible, else the bot) and recorded in task_attachments.
//
// Entry point: preloadFeishu(task, origin, home) — run before a task starts; returns the /session paths of its images.
import {existsSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {db, now, earlierMessages} from '../../core/sdk.ts';
import {larkDownload} from './lark.ts';

const IMG=/img_v\d_[\w-]+/g,FILE=/file_v\d_[\w-]+/g;
/** At most this many images and this many files are fetched per task. */
const MAX_PER_KIND=6;
// File names as stored: "[文件 名称 file_v3_…]" (pushed events) or "<file key="file_v3_…" name="名称"/>" (lark-cli, polled).
function fileName(text:string,key:string){
 const esc=key.replace(/[-]/g,'\\-');
 const pushed=text.match(new RegExp(`\\[(?:文件|File) (.+?) ${esc}\\]`))?.[1];
 const keyFirst=text.match(new RegExp(`<file[^>]*key="${esc}"[^>]*name="([^"]+)"`))?.[1];
 const nameFirst=text.match(new RegExp(`<file[^>]*name="([^"]+)"[^>]*key="${esc}"`))?.[1];
 return (pushed||keyFirst||nameFirst||'').trim();
}
const safe=(s:string)=>s.replace(/[^\w.\-一-龥]/g,'_').replace(/^\.+/,'').slice(-120);

export async function preloadFeishu(t:any,origin:any,home:string):Promise<string[]>{
 if(!origin.messageId||!origin.chatId)return [];
 const message=(id:string)=>db.prepare('SELECT * FROM chat_messages WHERE app_id=? AND message_id=?').get(origin.appId,id);
 const row:any=message(origin.messageId);
 if(!row)return [];
 // The request itself, the message it quotes, and the same sender's earlier messages (flagged as earlier).
 const rows:[any,boolean][]=[[row,false]];
 if(row.reply_to){const p=message(row.reply_to);if(p)rows.push([p,false]);}
 for(const r of earlierMessages(t,row))rows.push([r,true]);
 const wanted:{mid:string,key:string,kind:'image'|'file',name:string,earlier:boolean}[]=[];
 for(const [r,earlier] of rows){
  const text=String(r.text||'');
  for(const k of text.match(IMG)||[])if(!wanted.some(w=>w.key===k))wanted.push({mid:r.message_id,key:k,kind:'image',name:'',earlier});
  for(const k of text.match(FILE)||[])if(!wanted.some(w=>w.key===k))wanted.push({mid:r.message_id,key:k,kind:'file',name:fileName(text,k),earlier});
 }
 const dir=join(home,'downloads'),images:string[]=[];
 const known=new Map((db.prepare('SELECT key,path FROM task_attachments WHERE task_id=?').all(t.id) as any[]).map(x=>[x.key,x.path]));
 const pick=(kind:string)=>wanted.filter(w=>w.kind===kind).slice(0,MAX_PER_KIND);
 for(const w of [...pick('image'),...pick('file')]){
  // Already fetched for this task, or (images) already in downloads/: reuse it.
  let path:string|null=null;
  const prev=known.get(w.key);
  if(prev&&existsSync(join(home,prev.replace(/^\/session\//,''))))path=prev;
  else if(w.kind==='image'){
   const have=existsSync(dir)?readdirSync(dir).find(f=>f.startsWith(w.key)):undefined;
   if(have)path='/session/downloads/'+have;
  }
  if(!path){
   const out=w.kind==='image'?w.key:`${w.key.slice(-6)}-${safe(w.name||'file')}`;
   for(const as of ['user','bot']){
    const args=['im','+messages-resources-download','--message-id',w.mid,'--file-key',w.key,'--type',w.kind,'--output',out,'--as',as];
    const d=await larkDownload(origin.configSpace||t.space_id,args,home).catch(()=>null);
    if(d?.r?.ok&&d.files.length){path=d.files[0];break;}
   }
  }
  db.prepare('INSERT INTO task_attachments(task_id,message_id,key,kind,name,path,earlier,created) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(task_id,key) DO UPDATE SET path=excluded.path')
   .run(t.id,w.mid,w.key,w.kind,w.name||null,path,w.earlier?1:0,now());
  if(path&&w.kind==='image')images.push(path);
 }
 return images;
}
