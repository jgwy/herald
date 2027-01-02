// QQ official bot (API v2): gateway connection, inbound handling through the same collaboration
// pipeline as Feishu, and delivery under QQ's rules (passive replies within the reply window,
// Markdown with text fallback, rich media upload). The owner is bound with a one-time code.
//
// Entry points (used by channel.ts): qqConnect (gateway), deliver (outbound), quickReply (canned greetings),
// qqTyping ("typing…" in private chats); qqToken for anything else that calls the QQ API.
import {t as tr, localeForOrigin, translate} from '../../core/sdk.ts';
import WebSocket from 'ws';
import {randomInt,createHash} from 'node:crypto';
import {db, credential, getSetting, setSetting, event, now, seal, record, registerChat, enqueue, ownerDestination, AGENT, OWNER, type Inbound} from '../../core/sdk.ts';
// Prefer the current API endpoint and retain the legacy host for fallback.
const APIS = ['https://api.bot.qq.com', 'https://api.sgroup.qq.com'], TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
let apiBase = 0;
// QQ only accepts passive replies for a while after the user's message: groups 5 min / 5 replies, C2C 60 min / 4 replies.
// Outside that, active messages (1000 a day per group or user) are sent without msg_id.
const WINDOW = {group: 4.5 * 60e3, c2c: 55 * 60e3}, MAX_PASSIVE = {group: 5, c2c: 4}, CHUNK = 3000, DIRECT_UPLOAD = 5 * 1024 * 1024;
/** A cached access token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 120000;
const REPLIES_MAX = 5000;
type BotToken = {secret: string, token: Promise<string>, expires: number};
const tokens = new Map<string, BotToken>();
const replies = new Map<string, number>(), markdownOk = new Map<string, boolean>();
function bumpReply(id: string) {
 const n = (replies.get(id) || 0) + 1;
 replies.delete(id);
 replies.set(id, n);
 while (replies.size > REPLIES_MAX) {
  const oldest = replies.keys().next().value;
  if (oldest === undefined) break;
  replies.delete(oldest);
 }
}
const botId = (c: any) => `qqbot:${c.appId}`;
/** msg_seq: QQ deduplicates replies to one message by it. */
const msgSeq = () => randomInt(1, 65535);
export type QQStatus = (message: string) => void;

export async function qqToken(c: any) {
 const id = String(c.appId);
 const secret = createHash('sha256').update(String(c.appSecret)).digest('hex');
 const cached = tokens.get(id);
 if (cached?.secret===secret && cached.expires > Date.now()) return cached.token;
 const started = Date.now();
 // Gateway, typing and delivery can all need a fresh token at once. Keep
 // in-flight refreshes separate across rotations, even for the same app ID.
 const token = fetch(TOKEN_URL, {
  method:'POST', headers:{'content-type':'application/json'},
  body:JSON.stringify({appId:id,clientSecret:c.appSecret}),
  redirect:'error',signal:AbortSignal.timeout(15000),
 }).then(async r => {
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok || typeof d.access_token!=='string' || !d.access_token) {
   throw new Error(tr('Could not obtain QQ credentials: ','QQ 凭证换取失败：')+(d.code || r.status));
  }
  const ttl = Number(d.expires_in ?? 7200)*1000;
  entry.expires = Number.isFinite(ttl) ? started+ttl-Math.min(TOKEN_MARGIN_MS,ttl/2) : 0;
  return d.access_token as string;
 });
 const entry: BotToken = {secret, token, expires:Infinity};
 tokens.set(id,entry);
 try { return await token; }
 catch (e) { if (tokens.get(id)===entry) tokens.delete(id); throw e; }
}

async function api(c: any, method: string, path: string, body?: any): Promise<any> {
 const id = String(c.appId);
 const tokenRequest = qqToken(c);
 const entry = tokens.get(id);
 const token = await tokenRequest;
 const canSwitch = () => apiBase < APIS.length - 1;
 let r: Response;
 try {
  r = await fetch(APIS[apiBase] + path, {
   method,
   headers: {authorization: `QQBot ${token}`, 'content-type': 'application/json'},
   body: body ? JSON.stringify(body) : undefined,
   redirect: 'error', signal:AbortSignal.timeout(30000),
  });
 }
 // Switch domains only when this one can't be reached at all (never after a request may have gone out: no double sends).
 catch (e: any) {
  const unreachable = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(String(e?.cause?.code || e?.code || ''));
  if (canSwitch() && unreachable) {
   apiBase++;
   return api(c, method, path, body);
  }
  throw e;
 }
 if (r.status === 404 && path === '/gateway' && canSwitch()) {
  await r.body?.cancel();
  apiBase++;
  return api(c, method, path, body);
 }
 // Evict only the credential used for this rejected request. A message is never replayed automatically.
 if (r.status===401 && tokens.get(id)===entry) tokens.delete(id);
 const text = await r.text();
 let d: any = {};
 try { d = text ? JSON.parse(text) : {}; } catch { d = {raw: text.slice(0, 300)}; }
 if (!r.ok || (d.code && d.code !== 0)) {
  const where = path.split('/').slice(0, 3).join('/');
  const e: any = new Error(`QQ ${where} ${d.code || r.status}: ${d.message || d.msg || text.slice(0, 200)}`);
  e.code = d.code || r.status;
  throw e;
 }
 return d;
}

// ---------- gateway ----------
// Gateway opcodes: 0 dispatch, 1 heartbeat, 2 identify, 6 resume, 7 reconnect, 9 invalid session, 10 hello, 11 heartbeat ack.
// GROUP_AND_C2C (1<<25): group @ messages, C2C messages, bot added/removed; full group messages too when the bot has that permission.
const INTENTS = 1 << 25;
/** Close codes after which the access token is refetched, and after which the session cannot be resumed. */
const TOKEN_CLOSE_CODES = [4004, 4914, 4915], NEW_SESSION_CLOSE_CODES = [4006, 4007, 4009];
/** Reconnect delays: after a close, after a rate-limit close (4008), after a failed connect. */
const RECONNECT_MS = 5000, RATE_LIMITED_RECONNECT_MS = 60000, FAILED_CONNECT_RETRY_MS = 30000;

export function qqConnect(space: string, c: any, status: QQStatus, receive: (m: Inbound, x: any) => Promise<void>) {
 let stopped = false, socket: any, heartbeat: any, retry: any, seq: any = null, sessionId: string | null = null, ack = true;

 // op 10: identify (or resume the previous session), then heartbeat; a missed ack drops the connection.
 const hello = async (m: any) => {
  const active = socket;
  const token = await qqToken(c);
  if (stopped || socket!==active || active.readyState!==WebSocket.OPEN) return;
  const login = sessionId
   ? {op: 6, d: {token: `QQBot ${token}`, session_id: sessionId, seq}}
   : {op: 2, d: {token: `QQBot ${token}`, intents: INTENTS, shard: [0, 1], properties: {$os: 'linux', $browser: 'herald', $device: 'herald'}}};
  socket.send(JSON.stringify(login));
  clearInterval(heartbeat);
  ack = true;
  heartbeat = setInterval(() => {
   if (!ack) { socket.terminate(); return; }
   ack = false;
   socket.send(JSON.stringify({op: 1, d: seq}));
  }, m.d.heartbeat_interval);
 };
 const dispatch = async (m: any) => {
  if (m.t === 'READY') { sessionId = m.d.session_id; status(tr('Connected','长连接已就绪')); }
  else if (m.t === 'RESUMED') status(tr('Reconnected','长连接已恢复'));
  else await onEvent(space, c, m.t, m.d, receive).catch((e: any) => { status(tr('Message processing failed: ','消息处理失败：') + String(e?.message || e).slice(0, 120)); });
 };
 const onMessage = async (raw: any) => {
  let m: any;
  try { m = JSON.parse(raw.toString()); } catch { return; }
  if (m.s != null) seq = m.s;
  if (m.op === 10) await hello(m);
  else if (m.op === 11) ack = true;
  else if (m.op === 7) socket.close();
  else if (m.op === 9) { sessionId = null; seq = null; socket.close(); }
  else if (m.op === 0) await dispatch(m);
 };
 const onClose = (code: number) => {
  clearInterval(heartbeat);
  if (TOKEN_CLOSE_CODES.includes(code)) tokens.delete(String(c.appId));
  if (NEW_SESSION_CLOSE_CODES.includes(code)) { sessionId = null; seq = null; }
  if (!stopped) retry = setTimeout(connect, code === 4008 ? RATE_LIMITED_RECONNECT_MS : RECONNECT_MS);
 };
 const connect = async () => {
  if (stopped) return;
  try {
   const g: any = await api(c, 'GET', '/gateway');
   if (stopped) return;
   const active = socket = new WebSocket(g.url,{handshakeTimeout:15000});
   socket.on('message', (raw:any) => {
    if (!stopped && active===socket) void onMessage(raw).catch(() => active.terminate());
   });
   socket.on('close', onClose);
   socket.on('error', () => { try { socket.terminate(); } catch {} });
  } catch (e: any) {
   if (stopped) return;
   status(tr('Could not connect. Retrying automatically: ','连接失败，将自动重试：') + String(e?.message || e).slice(0, 160));
   if (!stopped) retry = setTimeout(connect, FAILED_CONNECT_RETRY_MS);
  }
 };
 void connect();
 return {stop: () => { stopped = true; clearTimeout(retry); clearInterval(heartbeat); try { socket?.close(); } catch {} }};
}

// ---------- inbound ----------
function quickReply(text: string, isOwner: boolean) {
 const t = text.replace(/[\s，。！!？?~～、,.]/g, '').toLowerCase();
 if (/^(你好|您好|hi|hello|hey|goodmorning|goodafternoon|goodevening|嗨|哈喽|在吗|在不在|在么|早|早上好|早安|午安|晚上好)/.test(t)) {
  return isOwner ? tr('I’m here. How can I help?','在的，有什么要我做？') : tr('Hi, I’m {agent}, {owner}’s assistant. How can I help?','你好，我是 {agent}，{owner}的智能体助手。有什么可以帮你？',{agent:AGENT,owner:OWNER});
 }
 if (/^(谢谢|谢啦|多谢|感谢|thanks|thankyou|thx|辛苦)/.test(t)) return tr('You’re welcome!','不客气～');
 if (/^(?:晚安|goodnight)/.test(t)) return tr('Good night!','晚安～');
 return null;
}
const label = (id: string) => id ? tr('Member {id}','成员{id}',{id:id.slice(-4)}) : tr('member','成员');
function attachmentsOf(d: any) {
 const list = Array.isArray(d.attachments) ? d.attachments : [];
 return list.map((a: any) => ({
  url: String(a.url || '').replace(/^\/\//, 'https://'),
  type: String(a.content_type || ''),
  name: String(a.filename || ''),
  asr: a.asr_refer_text || '',
 })).filter((a: any) => a.url);
}
/** How an attachment shows in the message text. */
function attachmentTag(a: any) {
 if (a.type.startsWith('image')) return '[图片]';
 if (a.type.startsWith('voice') || a.type === 'audio') return a.asr?tr('[Voice: {text}]','[语音：{text}]',{text:a.asr}):tr('[Voice]','[语音]');
 if (a.type.startsWith('video')) return tr('[Video]','[视频]');
 return `[文件 ${a.name}]`;
}
function describe(list: any[]) { return list.map(attachmentTag).join(' '); }
// Every message's attachment URLs are kept for a day, so a request like "你看看" can use the images the same person (or
// anyone, just before) sent without @-ing Herald (attachments.ts preloadQQ). The URLs are QQ CDN links, valid for hours.
db.exec('CREATE TABLE IF NOT EXISTS qq_files(app_id TEXT,message_id TEXT,chat_id TEXT,sender_id TEXT,idx INTEGER,url TEXT,type TEXT,name TEXT,created TEXT,PRIMARY KEY(app_id,message_id,idx))');
const KEPT_FILES_PER_MESSAGE = 9, KEEP_FILES_MS = 864e5;
function keepFiles(appId: string, m: {messageId: string, chatId: string, senderId: string, created: string}, files: any[]) {
 const ins = db.prepare('INSERT OR IGNORE INTO qq_files VALUES(?,?,?,?,?,?,?,?,?)');
 files.slice(0, KEPT_FILES_PER_MESSAGE).forEach((a, i) => ins.run(appId, m.messageId, m.chatId, m.senderId, i, a.url, a.type, a.name, m.created));
 db.prepare('DELETE FROM qq_files WHERE created<?').run(new Date(Date.now() - KEEP_FILES_MS).toISOString());
}
/** A "key=value" entry of the message scene's ext list (e.g. ref_msg_idx, the message quoted). */
const refIndex = (d: any, key: string) => {
 for (const e of d.message_scene?.ext || []) {
  const [k, v] = String(e).split('=');
  if (k?.trim() === key && v) return v.trim();
 }
 return null;
};
const MENTION = /<@!?[^>]+>/;

async function onEvent(space: string, c0: any, type: string, d: any, receive: (m: Inbound, x: any) => Promise<void>) {
 const c = credential(space, 'qq');
 if (!c?.enabled || c.appId !== c0.appId) return;
 if (type === 'GROUP_ADD_ROBOT' || type === 'GROUP_DEL_ROBOT') {
  const added = type === 'GROUP_ADD_ROBOT';
  registerChat(c.appId, space, String(d.group_openid), {name: tr('QQ group ','QQ群 ')+String(d.group_openid).slice(-6), kind: 'group', member: added});
  event('collab', added ? tr('{agent} joined a QQ group.','{agent} 被拉进一个 QQ 群',{agent:AGENT}) : tr('{agent} left a QQ group.','{agent} 被移出一个 QQ 群',{agent:AGENT}), space);
  return;
 }
 if (!['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'].includes(type)) return;
 const isPrivate = type === 'C2C_MESSAGE_CREATE';
 const senderId = String(isPrivate ? d.author?.user_openid : d.author?.member_openid || '');
 const chatId = String(isPrivate ? senderId : d.group_openid || '');
 if (!senderId || !chatId || !d.id) return;
 const files = attachmentsOf(d);
 const content = String(d.content || '');
 const text = [content.replace(/<@!?[^>]+>/g, '').trim(), describe(files)].filter(Boolean).join(' ');

 // One-time owner binding: the dashboard shows a code, the owner sends「绑定 <code>」in a private chat.
 const bind = getSetting('qqBind', null), code = text.match(/^(?:绑定\s*|\/?bind\s+)(\d{6})$/i)?.[1];
 if (isPrivate && code && bind?.space === space && bind.appId === c.appId && bind.appId === credential(space,'qq')?.appId && bind.code === code && bind.expires > Date.now()) {
  db.prepare('UPDATE credentials SET value=?,updated=? WHERE space_id=? AND kind=?')
   .run(seal({...c, ownerId: senderId, privateChatId: senderId}), now(), space, 'qq');
  setSetting('qqBind', null);
  event('config', tr('Owner’s QQ account linked.','QQ 已绑定本人账号'), space);
  const origin = {platform: 'qq', configSpace: space, appId: c.appId, chatId, senderId, isPrivate: true, messageId: d.id, msgTime: now()};
  await deliver(credential(space,'qq'),origin,translate(localeForOrigin({...origin,isOwner:true}),
   'QQ linked. Your messages here will be treated as owner-authorized requests.','已绑定：以后你在 QQ 里发的消息按本人授权的工作处理。'),[]);
  return;
 }

 const isOwner = !!c.ownerId && senderId === c.ownerId;
 // Group messages other than @ events address Herald only when their mentions mark it.
 const addressed = type !== 'GROUP_MESSAGE_CREATE'
  || (Array.isArray(d.mentions) && d.mentions.some((x: any) => x?.is_you || x?.bot === true))
  || MENTION.test(content) && content.includes(botId(c));
 const m: Inbound = {
  messageId: String(d.id), chatId, senderId,
  senderName: isOwner ? OWNER : String(d.author?.username || '').trim() || label(senderId),
  senderType: 'user', text: text || tr('[Empty message]','[空消息]'),
  mentions: addressed ? [botId(c)] : [],
  replyTo: refIndex(d, 'ref_msg_idx'), threadId: null,
  created: d.timestamp ? new Date(d.timestamp).toISOString() : now(),
  isPrivate, source: 'event',
 };
 // With full group messages on, an @ message can arrive first as a plain group message (its mentions[].is_you marks Herald;
 // some bots get @s only this way); the @ event, when it comes, upgrades it.
 if (type === 'GROUP_AT_MESSAGE_CREATE') {
  db.prepare('DELETE FROM chat_messages WHERE app_id=? AND message_id=? AND addressed=0 AND task_id IS NULL AND handled IS NULL')
   .run(c.appId, m.messageId);
 }
 // Everything else is the shared pipeline (core/conversation/inbound.ts); QQ keeps the files and names the chat.
 const recorded = (_row: any, fresh: boolean) => {
  if (fresh && files.length) try { keepFiles(c.appId, m, files); } catch {}
  registerChat(c.appId, space, chatId, {member: true, ...(isPrivate ? {kind: 'p2p', name: tr('QQ DM with ','QQ 私聊 ')+m.senderName} : {})});
 };
 await receive(m, {self: botId(c), hasFiles: files.length > 0, origin: {msgTime: m.created, attachments: files.slice(0, 6)}, recorded});
}
// QQ has no reactions, so greetings get an instant canned reply (no model run); acknowledgements stay silent to avoid ping-pong.
export {quickReply};
/** "Typing…" in private chats while Herald works (C2C only; groups have no such signal). */
export function qqTyping(c: any, origin: any) {
 if (!origin.isPrivate) return;
 const body = {msg_type: 6, input_notify: {input_type: 1, input_second: 60}, msg_seq: msgSeq(), msg_id: origin.messageId};
 void api(c, 'POST', `/v2/users/${origin.chatId}/messages`, body).catch(() => {});
}

// ---------- outbound ----------
// QQ text messages do not render Markdown; keep the structure readable when we have to fall back.
const plain = (s: string) => s
 .replace(/<at user_id="[^"]*">([^<]*)<\/at>/g, '@$1')
 .replace(/\*\*([^*]+)\*\*/g, '$1')
 .replace(/^#{1,6}\s+/gm, '')
 .replace(/`{3}[a-z]*\n?/g, '')
 .replace(/`([^`]+)`/g, '$1')
 .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 $2');
const mdClean = (s: string) => s.replace(/<at user_id="[^"]*">([^<]*)<\/at>/g, '@$1');
/** Splits text into pieces of at most n characters, at a line break when one falls in the second half. */
function chunks(s: string, n: number) {
 const out: string[] = [];
 let rest = s.trim();
 while (rest.length > n) {
  let cut = rest.lastIndexOf('\n', n);
  if (cut < n * 0.5) cut = n;
  if (/[\uD800-\uDBFF]/.test(rest[cut-1])) cut--;
  out.push(rest.slice(0, cut));
  rest = rest.slice(cut).trim();
 }
 if (rest) out.push(rest);
 return out;
}
/** QQ media file_type: 1 image, 2 video, 3 voice, 4 file. */
const fileType = (name: string) => {
 if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) return 1;
 if (/\.(mp4|mov)$/i.test(name)) return 2;
 if (/\.(silk|amr|mp3|wav)$/i.test(name)) return 3;
 return 4;
};
/** A send error that means this bot may not send Markdown (fall back to plain text). */
const markdownRefused = (e: any) => Number.isInteger(e.code) && /markdown|11255|权限|permission/i.test(String(e.message) + e.code);

// Sends text (+ files) under QQ's rules. Returns the ref_idx of the first message (used to recognise quote-replies).
// Only the owner's own private reply may move to their supervisor chat.
// Files arrive already read (deliverOutbox checks where they really are), so this never opens agent-provided paths.
export async function deliver(c: any, origin: any, body: string, files: {name: string, data: Buffer}[], receipt?:string): Promise<string | null> {
 const scope = origin.isPrivate ? 'users' : 'groups', target = origin.isPrivate ? (origin.chatId || origin.openId) : origin.chatId;
 if (!target) throw new Error(tr('Choose a QQ conversation.','QQ 目标会话缺失'));
 const msgTime = Date.parse(origin.msgTime || '') || 0, window = origin.isPrivate ? WINDOW.c2c : WINDOW.group;
 const maxPassive = origin.isPrivate ? MAX_PASSIVE.c2c : MAX_PASSIVE.group;
 const replyKey = JSON.stringify([c.appId,scope,target,origin.messageId]);
 const passive = () => origin.messageId && Date.now() - msgTime < window && (replies.get(replyKey) || 0) < maxPassive;
 // Each logical reply part keeps its msg_seq across repeated delivery attempts.
 let partNumber=0;
 const send = async (payload: any) => {
  const usePassive = passive();
  const sequence = usePassive && receipt
   ? createHash('sha256').update(JSON.stringify([receipt,partNumber])).digest().readUInt32BE(0) % 2147483647 + 1
   : msgSeq();
  const r = await api(c, 'POST', `/v2/${scope}/${target}/messages`, {...payload, msg_seq: sequence, ...(usePassive ? {msg_id: origin.messageId} : {})});
  partNumber++;
  if (usePassive) bumpReply(replyKey);
  return r;
 };
 let first: string | null = null;
 const sentTexts: string[] = [];
 const sendFile = async (f: {name: string, data: Buffer}) => {
  if (f.data.length > DIRECT_UPLOAD) throw new Error(tr('{file} exceeds the QQ upload limit of 5 MB. Share a Feishu or cloud storage link.','附件 {file} 超过 5MB（QQ 直接上传的上限）；大文件放飞书文档或网盘发链接',{file:f.name}));
  const type = fileType(f.name);
  const up = await api(c, 'POST', `/v2/${scope}/${target}/files`, {
   file_type: type, srv_send_msg: false, file_data: f.data.toString('base64'), ...(type === 4 ? {file_name: f.name} : {}),
  });
  return send({msg_type: 7, media: {file_info: up.file_info}, content: type === 4 ? f.name : ' '});
 };
 // Markdown first unless this bot is known not to have it; the first refusal switches the bot to plain text for good.
 const sendText = async (part: string) => {
  let r: any;
  if (markdownOk.get(c.appId) !== false) {
   try {
    r = await send({msg_type: 2, markdown: {content: mdClean(part)}});
    markdownOk.set(c.appId, true);
   } catch (e: any) {
    if (markdownOk.get(c.appId) === true || !markdownRefused(e)) throw e;
    markdownOk.set(c.appId, false);
   }
  }
  if (!r) r = await send({msg_type: 0, content: plain(part)});
  return r;
 };
 try {
  for (const f of files) {
   const r = await sendFile(f);
   first = first || r.ext_info?.ref_idx || r.id || null;
  }
  for (const part of chunks(body, CHUNK)) {
   const r = await sendText(part);
   first = first || r.ext_info?.ref_idx || r.id || null;
   sentTexts.push(part);
  }
 } catch (e: any) {
  // Private messages to other people and group replies stay within their audience.
  if (Number(e.code)!==22009 || !origin.isPrivate || !c.ownerId || target!==c.ownerId || origin.teamUserId) throw e;
  const s = getSetting('supervisor', null), sc = s && credential(s.spaceId, s.kind);
  if (sc) {
   const owner = ownerDestination(s.spaceId,s.kind,sc);
   const notice = localeForOrigin(owner)==='en'
    ? `QQ direct message limit reached. Forwarded text:\n\n${body.slice(0,8000)}`
    : `QQ 私聊发送已达上限，内容转给你：\n\n${body.slice(0, 8000)}`;
   enqueue(owner, notice, {kind: 'notice'});
   event('delivery', tr('QQ delivery limit reached. Forwarded the reply to the owner on Feishu.','QQ 回复超出平台发送限制，已转到本人飞书'), origin.configSpace);
   return 'forwarded';
  }
  throw e;
 }

 if (sentTexts.length) {
  const sent: Inbound = {
   messageId: first || `sent-${Date.now()}`, chatId: target, senderId: botId(c), senderName: AGENT, senderType: 'app',
   text: sentTexts.join('\n'), mentions: [], replyTo: null, threadId: null, created: now(), isPrivate: !!origin.isPrivate, source: 'event',
  };
  record(origin.configSpace, c.appId, sent, botId(c), c.ownerId || '');
 }
 return first;
}
