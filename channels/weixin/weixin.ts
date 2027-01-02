// WeChat through Tencent's iLink Bot API — the protocol behind the official OpenClaw Weixin channel
// (@tencent-weixin/openclaw-weixin 2.4.x, installed with `npx @tencent-weixin/openclaw-weixin-cli install`), re-implemented here
// so WeChat runs through the same pipeline as Feishu and QQ. Scanning the QR code with WeChat creates a bot bound to that
// account; it only does direct chats, and by default only the person who scanned can talk to it (the owner).
// The protocol is not publicly documented and may change; bot_agent says honestly that this is Herald.
import {t as tr} from '../../core/sdk.ts';
import {createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, randomUUID} from 'node:crypto';
import {lookup as dnsLookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {credential, saveCredential, getSetting, setSetting, event, now, record, registerChat, AGENT, OWNER, type Inbound} from '../../core/sdk.ts';
const API='https://ilinkai.weixin.qq.com',CDN='https://novac2c.cdn.weixin.qq.com/c2c';
const CHANNEL_VERSION='2.4.10',CLIENT_VERSION=String((2<<16)|(4<<8)|10),BASE_INFO={channel_version:CHANNEL_VERSION,bot_agent:'Herald/1.0 (iLink bot channel)'};
const STALE_TOKEN=-14,TEXT_LIMIT=4000,MAX_DOWNLOAD=30*1024*1024;
export type WeixinStatus=(message:string)=>void;

// uint64 ids (message_id, msg_id, svr_id) arrive as bare numbers: quote them before JSON.parse so they keep every digit.
const parse=(text:string)=>{try{return text?JSON.parse(text.replace(/"(message_id|msg_id|svr_id)"\s*:\s*(\d{15,})/g,'"$1":"$2"')):{};}catch{return {raw:text.slice(0,300)};}};
const uin=()=>Buffer.from(String(randomInt(0,4294967295))).toString('base64');
async function post(base:string,path:string,body:any,token?:string,timeoutMs=15000):Promise<any>{
 const headers:Record<string,string>={'Content-Type':'application/json','AuthorizationType':'ilink_bot_token','X-WECHAT-UIN':uin(),'iLink-App-Id':'bot','iLink-App-ClientVersion':CLIENT_VERSION};
 if(token)headers.Authorization=`Bearer ${token}`;
 const r=await fetch(`${base.replace(/\/+$/,'')}/${path}`,{method:'POST',headers,body:JSON.stringify({...body,base_info:BASE_INFO}),signal:AbortSignal.timeout(timeoutMs),redirect:'error'});
 const d=parse(await r.text());if(!r.ok)throw Object.assign(new Error(tr('WeChat {path} HTTP {status}','微信 {path} HTTP {status}',{path:path.split('?')[0],status:r.status})),{status:r.status});return d;}
async function get(base:string,path:string,timeoutMs=35000):Promise<any>{
 const r=await fetch(`${base.replace(/\/+$/,'')}/${path}`,{headers:{'iLink-App-Id':'bot','iLink-App-ClientVersion':CLIENT_VERSION},signal:AbortSignal.timeout(timeoutMs),redirect:'error'});
 if(!r.ok)throw Object.assign(new Error(tr('WeChat {path} HTTP {status}','微信 {path} HTTP {status}',{path:path.split('?')[0],status:r.status})),{status:r.status});return parse(await r.text());}
const failed=(d:any)=>Number(d?.ret||0)!==0||Number(d?.errcode||0)!==0;
const errText=(d:any)=>`ret=${d?.ret??''} errcode=${d?.errcode??''} ${d?.errmsg||''}`.trim();

// ---------- login (QR) ----------
type Login={space:string,phase:'waiting'|'scanned'|'need_verify'|'confirmed'|'failed',qrUrl:string,qrcode:string,base:string,started:number,refreshes:number,verify?:string,error?:string};
const logins=new Map<string,Login>();
export function weixinLoginState(space:string){const l=logins.get(space);return l?{phase:l.phase,qrUrl:l.qrUrl,error:l.error||'',started:new Date(l.started).toISOString()}:null;}
async function newQr(l:Login){const c=credential(l.space,'weixin');const d=await post(API,'ilink/bot/get_bot_qrcode?bot_type=3',{local_token_list:c?.token?[c.token]:[]});
 if(!d.qrcode||!d.qrcode_img_content)throw new Error(tr('Could not get a QR code: ','没拿到二维码：')+errText(d));l.qrcode=d.qrcode;l.qrUrl=d.qrcode_img_content;l.base=API;l.phase='waiting';l.verify=undefined;}
export async function weixinLoginStart(space:string,onDone:()=>Promise<void>){
 const old=logins.get(space);if(old&&['waiting','scanned','need_verify'].includes(old.phase)&&Date.now()-old.started<480e3)return weixinLoginState(space);
 const l:Login={space,phase:'waiting',qrUrl:'',qrcode:'',base:API,started:Date.now(),refreshes:0};logins.set(space,l);await newQr(l);
 void (async()=>{
  while(logins.get(space)===l&&Date.now()-l.started<480e3&&!['confirmed','failed'].includes(l.phase)){
   let d:any;try{d=await get(l.base,`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(l.qrcode)}${l.verify?`&verify_code=${encodeURIComponent(l.verify)}`:''}`);}catch{d={status:'wait'};}
   const st=String(d.status||'wait');
   if(st==='scaned')l.phase='scanned';
   else if(st==='need_verifycode'){l.phase='need_verify';l.verify=undefined;}
   else if(st==='scaned_but_redirect'&&d.redirect_host){
    try{const rh=await assertSafeHttpsHost(`https://${String(d.redirect_host).trim()}`);if(rh.pathname==='/'&&!rh.search&&!rh.hash)l.base=`https://${rh.host}`;}
    catch{l.phase='failed';l.error=tr('Unsafe sign-in redirect.','登录重定向地址不安全');break;}
   }
   else if(st==='expired'||st==='verify_code_blocked'){if(++l.refreshes>3){l.phase='failed';l.error=tr('The QR code expired. Start sign-in again.','二维码多次过期，请重新发起');break;}try{await newQr(l);}catch(e:any){l.phase='failed';l.error=String(e.message);break;}}
   else if(st==='binded_redirect'){l.phase='confirmed';await onDone();break;}
   else if(st==='confirmed'){
    if(!d.ilink_bot_id||!d.bot_token){l.phase='failed';l.error=tr('QR code confirmed, but bot credentials were missing.','扫码确认了，但没拿到机器人凭据');break;}
    const c=credential(space,'weixin')||{};
    // The person who scanned is the owner: by default only they can talk to the bot.
    saveCredential(space,'weixin',{...c,enabled:true,token:d.bot_token,botId:d.ilink_bot_id,appId:d.ilink_bot_id,baseUrl:d.baseurl||API,ownerId:d.ilink_user_id||c.ownerId||'',privateChatId:d.ilink_user_id||c.privateChatId||'',loggedIn:now()});
    setSetting(`weixinCursor:${space}`,'');event('config',tr('WeChat connected via QR code.','微信已扫码登录'),space);l.phase='confirmed';await onDone();break;}
   await new Promise(r=>setTimeout(r,1000));
  }
  if(logins.get(space)===l&&!['confirmed','failed'].includes(l.phase)){l.phase='failed';l.error=tr('Sign-in timed out. Start again.','登录超时，请重新发起');}
 })();
 return weixinLoginState(space);
}
export function weixinLoginVerify(space:string,code:string){const l=logins.get(space);if(!l||l.phase!=='need_verify')throw Object.assign(new Error(tr('No verification code is needed right now.','现在不需要验证码')),{statusCode:409});if(!/^\d{2,8}$/.test(code))throw Object.assign(new Error(tr('Enter the numeric code shown in WeChat on your phone.','验证码是手机微信上显示的数字')),{statusCode:400});l.verify=code;l.phase='scanned';return weixinLoginState(space);}

// ---------- receive (long poll) ----------
// The reply context token of each peer: required when answering them, refreshed by every message they send.
const ctxKey=(space:string)=>`weixinCtx:${space}`;
const contextFor=(space:string,user:string)=>(getSetting(ctxKey(space),{})||{})[user]||'';
function rememberContext(space:string,user:string,token:string){if(!token)return;const m=getSetting(ctxKey(space),{})||{};if(m[user]===token)return;m[user]=token;setSetting(ctxKey(space),m);}

export function weixinConnect(space:string,c0:any,status:WeixinStatus,receive:(m:Inbound,x:any)=>Promise<void>){
 let stopped=false;const ctl=new AbortController();
 const pause=(ms:number)=>new Promise(r=>{const t=setTimeout(r,ms);ctl.signal.addEventListener('abort',()=>{clearTimeout(t);r(null);},{once:true});});
 void (async()=>{
  let failures=0;status(tr('Connected. Waiting for messages.','长连接已启动，等待消息'));
  void post(c0.baseUrl||API,'ilink/bot/msg/notifystart',{},c0.token,10000).catch(()=>{});
  while(!stopped){
   const c=credential(space,'weixin');if(!c?.enabled||!c.token||c.appId!==c0.appId)return;
   let d:any;
   try{d=await post(c.baseUrl||API,'ilink/bot/getupdates',{get_updates_buf:getSetting(`weixinCursor:${space}`,'')||''},c.token,40000);}
   catch(e:any){if(stopped)return;if(e?.name==='TimeoutError')continue;failures++;await pause(failures>=3?30e3:2e3);continue;}
   if(Number(d.ret)===STALE_TOKEN||Number(d.errcode)===STALE_TOKEN){status(tr('Your WeChat session expired. Scan the QR code again on the dashboard.','微信登录已失效，请在看板重新扫码'));event('error',tr('WeChat session expired (error -14). Scan the QR code again.','微信登录已失效（errcode -14），需要重新扫码'),space);await pause(3600e3);continue;}
   if(failed(d)){failures++;if(failures===3)status(tr('Could not receive messages: ','收消息失败：')+errText(d).slice(0,120));await pause(failures>=3?30e3:2e3);continue;}
   if(failures)status(tr('Connected','长连接已就绪'));failures=0;
   if(d.get_updates_buf)setSetting(`weixinCursor:${space}`,d.get_updates_buf);
   for(const m of Array.isArray(d.msgs)?d.msgs:[])await onMessage(space,c,m,receive).catch(e=>status(tr('Message processing failed: ','消息处理失败：')+String(e?.message||e).slice(0,120)));
  }
 })();
 return {stop:()=>{stopped=true;ctl.abort();void post(c0.baseUrl||API,'ilink/bot/msg/notifystop',{},c0.token,5000).catch(()=>{});}};
}

const ITEM={TEXT:1,IMAGE:2,VOICE:3,FILE:4,VIDEO:5};
function inboundText(m:any){const parts:string[]=[],files:any[]=[];
 for(const it of Array.isArray(m.item_list)?m.item_list:[]){
  if(it.type===ITEM.TEXT&&it.text_item?.text)parts.push(String(it.text_item.text));
  else if(it.type===ITEM.VOICE)parts.push(it.voice_item?.text?tr('[Voice: {text}]','[语音：{text}]',{text:it.voice_item.text}):tr('[Voice]','[语音]'));
  else if(it.type===ITEM.IMAGE){parts.push('[图片]');files.push({kind:'image',media:it.image_item?.media,aeskey:it.image_item?.aeskey||'',name:''});}
  else if(it.type===ITEM.FILE){parts.push(`[文件 ${it.file_item?.file_name||''}]`);files.push({kind:'file',media:it.file_item?.media,name:String(it.file_item?.file_name||'')});}
  else if(it.type===ITEM.VIDEO){parts.push(tr('[Video]','[视频]'));files.push({kind:'video',media:it.video_item?.media,name:''});}
  const q=it.ref_msg;if(q){const t=q.message_item?.text_item?.text||q.title||'';if(t)parts.unshift(tr('[Quote: {text}]','〔引用：{text}〕',{text:String(t).slice(0,200)}));}
 }
 return {text:parts.join(' ').trim(),files:files.filter(f=>f.media)};}

async function onMessage(space:string,c:any,m:any,receive:(m:Inbound,x:any)=>Promise<void>){
 if(Number(m.message_type)!==1)return;  // only messages from people (2 = the bot's own)
 const senderId=String(m.from_user_id||'');if(!senderId)return;
 const isOwner=!!c.ownerId&&senderId===c.ownerId;
 rememberContext(space,senderId,String(m.context_token||''));
 const {text,files}=inboundText(m);
 const mid=String(m.message_id||m.client_id||`${senderId}-${m.create_time_ms||Date.now()}`);
 const im:Inbound={messageId:mid,chatId:senderId,senderId,senderName:isOwner?OWNER:tr('WeChat user ','微信用户')+senderId.slice(0,4),senderType:'user',text:text||tr('[Empty message]','[空消息]'),mentions:[c.appId],replyTo:null,threadId:null,created:m.create_time_ms?new Date(Number(m.create_time_ms)).toISOString():now(),isPrivate:true,source:'event'};
 // Everything else is the shared pipeline (core/conversation/inbound.ts); WeChat names the chat and keeps the files.
 await receive(im,{self:c.appId,hasFiles:files.length>0,origin:{attachments:files.slice(0,6)},recorded:()=>registerChat(c.appId,space,senderId,{member:true,kind:'p2p',name:tr('WeChat DM with ','微信私聊 ')+im.senderName})});
}
/** Only the owner (who scanned) and people he added may start work; anyone else is recorded and not answered. */
export const weixinAdmit=(c:any,senderId:string)=>Array.isArray(c.allowFrom)&&c.allowFrom.includes(senderId);
/** "正在输入…" while Herald works. */
export function weixinTyping(c:any,origin:any){void typing({...c,space:origin.configSpace},origin.chatId,1).catch(()=>{});}
// WeChat has no reactions: a greeting gets a short canned reply (no model run) so it doesn't look ignored; thanks/ok stay silent.
export {greeting};

function greeting(text:string,isOwner:boolean){const t=text.replace(/[\s，。！!？?~～、,.]/g,'').toLowerCase();
 if(/^(你好|您好|hi|hello|hey|goodmorning|goodafternoon|goodevening|嗨|哈喽|在吗|在不在|在么|早|早上好|早安|午安|晚上好)/.test(t))return isOwner?tr('I’m here. How can I help?','在的，有什么要我做？'):tr('Hi, I’m {agent}, {owner}’s assistant. How can I help?','你好，我是 {agent}，{owner}的智能体助手。有什么可以帮你？',{agent:AGENT,owner:OWNER});
 if(/^(?:晚安|goodnight)/.test(t))return tr('Good night!','晚安～');
 return null;}
// "正在输入…": a ticket per user from getconfig, then sendtyping.
const tickets=new Map<string,{ticket:string,at:number}>();
async function typing(c:any,user:string,state:1|2){
 let t=tickets.get(user);if(!t||Date.now()-t.at>12*3600e3){const d=await post(c.baseUrl||API,'ilink/bot/getconfig',{ilink_user_id:user,context_token:contextFor(c.space||'',user)},c.token,10000);if(failed(d)||!d.typing_ticket)return;t={ticket:d.typing_ticket,at:Date.now()};tickets.set(user,t);}
 await post(c.baseUrl||API,'ilink/bot/sendtyping',{ilink_user_id:user,typing_ticket:t.ticket,status:state},c.token,10000);
}

// ---------- media ----------
const ecb=(key:Buffer,enc:boolean)=>enc?createCipheriv('aes-128-ecb',key,null):createDecipheriv('aes-128-ecb',key,null);
function mediaKey(f:any):Buffer|null{
 if(f.aeskey&&/^[0-9a-f]{32}$/i.test(f.aeskey))return Buffer.from(f.aeskey,'hex');
 const b=f.media?.aes_key?Buffer.from(String(f.media.aes_key),'base64'):null;if(!b)return null;
 if(b.length===16)return b;const s=b.toString('ascii');return /^[0-9a-f]{32}$/i.test(s)?Buffer.from(s,'hex'):null;}
function isBlockedIp(addr:string):boolean{
 const clean=addr.split('%',1)[0].replace(/^\[|\]$/g,'').toLowerCase();
 const kind=isIP(clean);
 if(kind===4){
  const [a,b,c]=clean.split('.').map(Number);
  return a===0||a===10||a===127||a>=224||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127)||(a===198&&(b===18||b===19))||(a===192&&b===0&&(c===0||c===2));
 }
 if(kind===6){
  if(clean==='::'||clean==='::1')return true;
  const v4dot=clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if(v4dot)return isBlockedIp(v4dot[1]);
  const v4hex=clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if(v4hex){const hi=parseInt(v4hex[1],16),lo=parseInt(v4hex[2],16);return isBlockedIp(`${hi>>8}.${hi&255}.${lo>>8}.${lo&255}`);}
  if(/^f[cd]/.test(clean)||/^fe[89ab]/.test(clean)||/^ff/.test(clean))return true;
  return false;
 }
 return true;
}
async function assertSafeHttpsHost(rawUrl:string):Promise<URL>{
 const u=new URL(rawUrl);
 if(u.protocol!=='https:'||u.username||u.password)throw new Error(tr('Use an HTTPS URL without embedded credentials.','仅允许无凭据的 https 地址'));
 const host=u.hostname.replace(/^\[|\]$/g,'').toLowerCase().replace(/\.$/,'');
 if(!host||host==='localhost'||host.endsWith('.internal')||host.endsWith('.local')||host==='metadata.google.internal')throw new Error(tr('Access to private network addresses is blocked.','禁止访问内网地址'));
 if(isIP(host)){if(isBlockedIp(host))throw new Error(tr('Access to private network addresses is blocked.','禁止访问内网地址'));}
 else{
  const addrs=await dnsLookup(host,{all:true,verbatim:true});
  if(!addrs.length||addrs.some(a=>isBlockedIp(a.address)))throw new Error(tr('Access to private network addresses is blocked.','禁止访问内网地址'));
 }
 return u;
}
async function readBodyWithLimit(r:Response,maxBytes:number):Promise<Buffer>{
 if(!r.body)return Buffer.alloc(0);
 const reader=r.body.getReader();
 const chunks:Uint8Array[]=[];
 let total=0;
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   if(!value)continue;
   total+=value.byteLength;
   if(total>maxBytes){await reader.cancel().catch(()=>{});throw new Error(tr('The file exceeds 30 MB.','文件超过 30MB'));}
   chunks.push(value);
  }
 }finally{reader.releaseLock();}
 return Buffer.concat(chunks,total);
}
async function safeHttpsFetch(rawUrl:string,timeoutMs:number,maxRedirects=3):Promise<Response>{
 let cur=rawUrl;
 for(let hop=0;hop<=maxRedirects;hop++){
  const u=await assertSafeHttpsHost(cur);
  const r=await fetch(u.toString(),{signal:AbortSignal.timeout(timeoutMs),redirect:'manual'});
  if(r.status>=300&&r.status<400){
   await r.body?.cancel().catch(()=>{});
   const loc=r.headers.get('location');
   if(!loc||hop===maxRedirects)throw new Error(tr('Too many redirects or missing destination (HTTP {status})','下载重定向过多或缺少目标（HTTP {status}）',{status:r.status}));
   cur=new URL(loc,u).toString();
   continue;
  }
  return r;
 }
 throw new Error(tr('Too many download redirects.','下载重定向过多'));
}
/** Downloads and decrypts an inbound image/file (for the task's /session/downloads). */
export async function weixinDownload(f:any):Promise<Buffer>{
 const url=f.media?.full_url||`${CDN}/download?encrypted_query_param=${encodeURIComponent(f.media?.encrypt_query_param||'')}`;
 const r=await safeHttpsFetch(url,60000,3);
 if(!r.ok){await r.body?.cancel().catch(()=>{});throw new Error(tr('Download failed. HTTP ','下载失败 HTTP ')+r.status);}
 const len=Number(r.headers.get('content-length')||0);
 if(len>MAX_DOWNLOAD){await r.body?.cancel().catch(()=>{});throw new Error(tr('The file exceeds 30 MB.','文件超过 30MB'));}
 const data=await readBodyWithLimit(r,MAX_DOWNLOAD);
 const key=mediaKey(f);if(!key)return data;const d=ecb(key,false);return Buffer.concat([d.update(data),d.final()]);}
async function upload(c:any,to:string,name:string,data:Buffer){
 const isImage=/\.(png|jpe?g|gif|webp|bmp)$/i.test(name),isVideo=/\.(mp4|mov)$/i.test(name),mediaType=isImage?1:isVideo?2:3;
 const key=randomBytes(16),filekey=randomBytes(16).toString('hex'),e=ecb(key,true),cipher=Buffer.concat([e.update(data),e.final()]);
 const u=await post(c.baseUrl||API,'ilink/bot/getuploadurl',{filekey,media_type:mediaType,to_user_id:to,rawsize:data.length,rawfilemd5:createHash('md5').update(data).digest('hex'),filesize:cipher.length,no_need_thumb:true,aeskey:key.toString('hex')},c.token);
 if(failed(u))throw new Error(tr('Could not get the upload URL: ','取上传地址失败：')+errText(u));
 const target=u.upload_full_url||`${CDN}/upload?encrypted_query_param=${encodeURIComponent(u.upload_param||'')}&filekey=${filekey}`;
 await assertSafeHttpsHost(target);
 let param='';for(let i=0;i<3&&!param;i++){const r=await fetch(target,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:cipher,redirect:'error',signal:AbortSignal.timeout(120000)});
  if(r.status>=400&&r.status<500)throw new Error(tr('Upload rejected: ','上传被拒：')+(r.headers.get('x-error-message')||r.status));if(r.ok)param=r.headers.get('x-encrypted-param')||'';}
 if(!param)throw new Error(tr('The upload returned no download parameters.','上传没有返回下载参数'));
 const media={encrypt_query_param:param,aes_key:Buffer.from(key.toString('hex'),'ascii').toString('base64'),encrypt_type:1};
 return isImage?{type:ITEM.IMAGE,image_item:{media,mid_size:cipher.length}}:isVideo?{type:ITEM.VIDEO,video_item:{media,video_size:cipher.length}}:{type:ITEM.FILE,file_item:{media,file_name:name,len:String(data.length)}};
}

// ---------- send ----------
const plain=(s:string)=>s.replace(/<at user_id="[^"]*">([^<]*)<\/at>/g,'@$1').replace(/!\[[^\]]*\]\([^)]*\)/g,'').replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g,'$1 $2');
function chunks(s:string,n:number){const out:string[]=[];let rest=s.trim();while(rest.length>n){let cut=rest.lastIndexOf('\n',n);if(cut<n*0.5)cut=n;out.push(rest.slice(0,cut));rest=rest.slice(cut).trim();}if(rest)out.push(rest);return out;}
/** Sends text (+ files) to one WeChat user; returns the id of the first message. Files arrive already read. */
export async function weixinDeliver(c:any,origin:any,body:string,files:{name:string,data:Buffer}[]):Promise<string|null>{
 const space=origin.configSpace,to=String(origin.chatId||origin.openId||'');if(!to)throw new Error(tr('Choose a WeChat recipient.','微信收件人缺失'));
 const context=contextFor(space,to);
 const send=async(item:any)=>{
  for(let attempt=0;;attempt++){
   const ctx=contextFor(space,to);
   const d=await post(c.baseUrl||API,'ilink/bot/sendmessage',{msg:{from_user_id:'',to_user_id:to,client_id:`herald:${Date.now()}-${randomBytes(4).toString('hex')}`,message_type:2,message_state:2,item_list:[item],context_token:ctx||undefined}},c.token);
   if(Number(d.ret)===STALE_TOKEN||Number(d.errcode)===STALE_TOKEN)throw new Error(tr('Your WeChat session expired. Scan the QR code again on the dashboard.','微信登录已失效，需要在看板重新扫码'));
   if(!failed(d))return d.message_id?String(d.message_id):null;
   const prepFail=Number(d.ret)===-2||/prepare failed/i.test(String(d.errmsg||''));
   if(prepFail&&attempt<2){await new Promise(r=>setTimeout(r,attempt===0?1000:3000));continue;}
   const err=new Error(tr('WeChat delivery failed:','微信发送失败：')+errText(d));
   if(prepFail)Object.assign(err,{retryable:true});
   throw err;
  }
 };
 let first:string|null=null;const sent:string[]=[];
 for(const part of chunks(plain(body),TEXT_LIMIT)){first=first||await send({type:ITEM.TEXT,text_item:{text:part}});sent.push(part);}
 for(const f of files){const item=await upload(c,to,f.name,f.data);first=first||await send(item);}
 void typing({...c,space},to,2).catch(()=>{});
 if(sent.length)record(space,c.appId,{messageId:first||`sent-${randomUUID()}`,chatId:to,senderId:c.appId,senderName:AGENT,senderType:'app',text:sent.join('\n'),mentions:[],replyTo:null,threadId:null,created:now(),isPrivate:true,source:'event'},c.appId,c.ownerId||'');
 return first;
}
