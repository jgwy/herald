// Feishu (Lark): company bots. Events arrive over the SDK's long connection; groups whose app lacks the include_bot
// scope are also read by a periodic poll (pollChats). Reactions are the pick-up signal; the owner's supervisor bot hosts
// his private chat and global-entry groups. Dashboard routes: routes.ts. The agent's Feishu tool (lark-cli): lark.ts.
// Messages to people that have a structured form or choices go as cards (cards.ts); button taps arrive as
// card.action.trigger callbacks on the same long connection.
//
// Entry point: the default export (the channel definition): start (bot identity + long connection + event handlers),
// deliver (sendFeishu), react, poll, the lark tool, the config view, preload and routes.
import {t as tr, withLocale} from '../../core/sdk.ts';
import {createRequire} from 'node:module';
import {createReadStream, fstatSync} from 'node:fs';
import {db, hash, now, getSetting, setSetting, event, credential, record, registerChat, openFileIn, defineChannel, refused, AGENT, type Inbound} from '../../core/sdk.ts';
import {contentText, pollChats, botMeta, feishuReceive} from './feishu.ts';
import {preloadFeishu} from './attachments.ts';
import {feishuRoutes} from './routes.ts';
import {checkTestDelivery, larkTool, larkRisk} from './tool.ts';
import {cardFor, cardLocale} from './cards.ts';
import {cardActions} from './card-taps.ts';
import {documentComments} from './doc-comments.ts';
import {reactions} from './reactions.ts';
import {sendSlot} from './send-budget.ts';
// One SDK client per bot, so its tenant token is cached instead of fetched again for every message and reaction.
const clients = new Map<string, any>();
// Keep the large generated client out of instances without an active bot.
const require = createRequire(import.meta.url);
const loadLark = (): typeof import('@larksuiteoapi/node-sdk') => require('@larksuiteoapi/node-sdk');

// Resolve unknown senders by open_id and cache the chat's member names per bot.
const memberReads = new Map<string, Promise<void>>();
const MEMBER_READ_GAP_MS = 10 * 60e3;
async function senderName(c: any, openId: string, chatId: string, isBot: boolean): Promise<string> {
 const lookup = db.prepare('SELECT name FROM agents WHERE app_id=? AND open_id=?');
 const cached = () => lookup.get(c.appId, openId)?.name as string || '';
 const name = cached();
 if (name || isBot || !openId || !chatId) return name;
 const key = c.appId + ':' + chatId;
 let read = memberReads.get(key);
 if (!read) {
  read = loadMembers(c,chatId).then(() => {
   setTimeout(() => memberReads.delete(key), MEMBER_READ_GAP_MS).unref();
  }, () => {
   // A transient failure should not hide sender names for a full cache interval.
   setTimeout(() => memberReads.delete(key), 30000).unref();
  });
  memberReads.set(key,read);
 }
 await read;
 return cached();
}

async function loadMembers(c: any, chatId: string) {
 const save = db.prepare("INSERT INTO agents(app_id,open_id,name,kind,seen,messages) VALUES(?,?,?,'person',?,0) ON CONFLICT(app_id,open_id) DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name");
 let pageToken = '';
 for (let page = 0; page < 10; page++) {
  const r: any = await larkClient(c).im.chatMembers.get({path: {chat_id: chatId}, params: {member_id_type: 'open_id', page_size: 100, ...(pageToken ? {page_token: pageToken} : {})}});
  if (!Array.isArray(r?.data?.items)) throw Error('Invalid member list');
  const seen = now();
  db.exec('SAVEPOINT feishu_members');
  try {
   for (const x of r.data.items) if (x.member_id && x.name) save.run(c.appId,x.member_id,x.name,seen);
   db.exec('RELEASE feishu_members');
  } catch (e) {
   db.exec('ROLLBACK TO feishu_members; RELEASE feishu_members');
   throw e;
  }
  if (!r.data.has_more || !r.data.page_token || pageToken===r.data.page_token) break;
  pageToken = r.data.page_token;
 }
}
const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const RESOLVE_CHAT_TIMEOUT_MS = 8000;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
 return new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timeout')), ms);
  timer.unref?.();
  p.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
 });
}

function larkClient(c: any) {
 const key = c.appId + ':' + hash(String(c.appSecret));
 let client = clients.get(key);
 if (!client) {
  const lark = loadLark();
  client = new lark.Client({appId: c.appId, appSecret: c.appSecret, loggerLevel: lark.LoggerLevel.error});
  clients.set(key, client);
 }
 return client;
}

async function patchCard(c: any, messageId: string, card: any) {
 const r: any = await larkClient(c).im.message.patch({path: {message_id: messageId}, data: {content: JSON.stringify(card)}});
 if (r?.code !== 0) throw new Error(tr('Could not update Feishu card: ','飞书更新卡片失败：')+(r?.msg || r?.code));
}

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tiff', 'tif', 'heic'];
const FILE_TYPE: Record<string, string> = {pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', csv: 'xls', ppt: 'ppt', pptx: 'ppt', mp4: 'mp4', opus: 'opus'};
/** Images up to this size go up as images; larger ones (and everything else) as files. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Text per message, and at most this many messages per reply. */
const MESSAGE_CHARS = 9000, MAX_MESSAGES = 6;

/** Uploads one attachment (read through a checked descriptor) as Herald's own resource; returns the message payload. */
async function uploadAttachment(client: any, f: {path: string, name: string}, roots: string[]) {
 const fd = openFileIn(roots, f.path), size = fstatSync(fd).size, ext = (f.name.split('.').pop() || '').toLowerCase();
 const stream = createReadStream(f.path, {fd});
 try {
  if (IMAGE_EXT.includes(ext) && size <= MAX_IMAGE_BYTES) {
   const r: any = await client.im.image.create({data: {image_type: 'message', image: stream}});
   const key = r?.image_key || r?.data?.image_key;
   if (!key) throw new Error(tr('Image upload failed.','图片上传失败'));
   return {msg_type: 'image', content: JSON.stringify({image_key: key})};
  }
  const r: any = await client.im.file.create({data: {file_type: FILE_TYPE[ext] || 'stream', file_name: f.name, file: stream}});
  const key = r?.file_key || r?.data?.file_key;
  if (!key) throw new Error(tr('File upload failed.','文件上传失败'));
  return {msg_type: 'file', content: JSON.stringify({file_key: key})};
 } finally { stream.destroy(); }
}

/** Herald's own sent message goes into chat_messages, so replies and the chat context see it. */
function recordSent(c: any, origin: any, sent: any, text: string) {
 if (!sent.message_id || !sent.chat_id) return;
 const meta = botMeta.get(c.appId);
 const self = meta?.openId || 'herald';
 record(origin.configSpace, c.appId, {
  messageId: sent.message_id, chatId: sent.chat_id, senderId: self, senderName: meta?.name || AGENT, senderType: 'app',
  text, mentions: [], replyTo: origin.messageId || null, threadId: origin.threadId || sent.thread_id || null,
  created: now(), isPrivate: !!origin.isPrivate, source: 'event',
 }, self, c.ownerId);
}

// Feishu's "too many requests" codes (app-wide and per-chat): no answer yet, worth retrying.
const RATE_LIMITED = new Set([99991400, 230020]);

/** The message as one card, when it has one (cards.ts): {id} once sent; null when it must go as text instead. */
async function sendCard(c: any, o: any, origin: any, files: any[], send: (payload: any) => Promise<any>) {
 const card = files.length ? null : cardFor(o, origin);
 if (!card) return null;
 try {
  const sent = await send({msg_type: 'interactive', content: JSON.stringify(card), uuid: o.id + '-card'});
  recordSent(c, origin, sent, o.body);
  return {id: (sent.message_id || null) as string | null};
 } catch (e: any) {
  // Refused: the plain text still goes out, the card's problem is shown in the events. No answer: the card may have
  // arrived, so the whole message is retried (same uuid) rather than sent a second time as text.
  if (!e?.refused) throw e;
  event('delivery', tr('Card rejected. Sending text instead: ','卡片没发出去，已改发文字：') + String(e?.response?.data?.msg || e?.message || e).slice(0, 200), null, o.task_id || null);
  return null;
 }
}

async function sendFeishu(c: any, origin: any, o: any, files: {path: string, name: string}[], roots: string[], confirmCard?: () => void) {
 const client = larkClient(c);
 let platformId: string | null = null;
 let replyMessageId = origin.messageId ? String(origin.messageId) : null;
 // A missing topic anchor must never turn a threaded reply into a group post.
 const topic=replyMessageId?.startsWith('omt_')?replyMessageId:origin.threadId;
 const inThread=!!topic||!!origin.inThread;
 if(topic&&origin.chatId&&(!replyMessageId||replyMessageId.startsWith('omt_'))){
  const row=db.prepare(`SELECT message_id FROM chat_messages WHERE app_id=? AND chat_id=? AND thread_id=?
   AND message_id GLOB 'om_*' ORDER BY created DESC LIMIT 1`).get(c.appId,origin.chatId,topic);
  replyMessageId=row?.message_id?String(row.message_id):null;
 }
 if(inThread&&!replyMessageId)throw refused(tr('No message is available in the requested thread.','目标话题中没有可回复的消息。'));
 // A reply to a message that already has a topic lands in that topic whatever reply_in_thread says, so a reply meant
 // for the group goes out as a fresh message instead.
 const hasTopic = async () => {
  const sentInTopic = db.prepare("SELECT 1 FROM outbox WHERE id!=? AND status='sent' AND json_extract(origin,'$.messageId')=? AND json_extract(origin,'$.inThread')=1 LIMIT 1")
   .get(o.id, replyMessageId);
  if (sentInTopic) return true;
  try {
   const r: any = await client.im.message.get({path: {message_id: replyMessageId}});
   return !!(r?.data?.items?.[0]?.thread_id);
  } catch { return false; }
 };
 // Only om_… message IDs can be replied to; omt_… is a thread_id and Feishu rejects it with 400 99992354.
 const replyable = !!replyMessageId && !replyMessageId.startsWith('omt_');
 const reply = replyable && (inThread || !origin.chatId || !(await hasTopic()));
 const target = origin.chatId ? 'chat:'+origin.chatId : 'user:'+origin.openId;
 const createDirect = async (payload: any) => {
  await sendSlot(target);
  return client.im.message.create({
   params: {receive_id_type: origin.chatId ? 'chat_id' : 'open_id'},
   data: {...payload, receive_id: origin.chatId || origin.openId},
  });
 };
 // For a fresh group post, anchor follow-up chunks and attachments under the first sent message's thread
 // so one reply never splits into separate topics.
 const shouldAnchorGroup = !reply && !origin.isPrivate && !!origin.chatId;
 let anchorMessageId: string | null = null;
 let anchorThreadId: string | null = null;
 const post = async (payload: any): Promise<any> => {
  if (reply && replyMessageId) {
   await sendSlot(target);
   return client.im.message.reply({path: {message_id: replyMessageId}, data: {...payload, reply_in_thread: inThread}});
  }
  if (anchorMessageId) {
   await sendSlot(target);
   return client.im.message.reply({path: {message_id: anchorMessageId}, data: {...payload, reply_in_thread: true}});
  }
  return createDirect(payload);
 };
 const canFallback = (d: any) => !inThread && !anchorMessageId && reply && !!(origin.chatId || origin.openId)
  && (d?.code === 99992354 || d?.code === 230011 || d?.code === 230006 || /not exists|not a valid|withdrawn/i.test(String(d?.msg || '')));
 const send = async (payload: any) => {
  const unwrap = (r: any) => {
   if (r.code !== 0) {
    if (RATE_LIMITED.has(r.code)) throw new Error(tr('Feishu rate limit ({code})','飞书限流（{code}）',{code:r.code}));
    throw refused(tr('Feishu rejected the request ({code}): ','飞书拒绝（{code}）：',{code:r.code})+String(r.msg||'').slice(0,200));
   }
   return r.data || {};
  };
  const r: any = await post(payload).catch(async (e: any) => {
   // An HTTP 4xx (not 429) is the platform's answer; no response, 5xx and rate limits are not.
   const st = e?.response?.status, d = e?.response?.data;
   // A regular chat reply can fall back to a fresh message in that chat.
   if (st && st < 500 && st !== 429 && !RATE_LIMITED.has(d?.code) && canFallback(d)) {
    return createDirect(payload).catch((e2: any) => {
     const st2 = e2?.response?.status, d2 = e2?.response?.data;
     if (st2 && st2 < 500 && st2 !== 429 && !RATE_LIMITED.has(d2?.code)) throw refused(tr('Feishu rejected the request (HTTP {status}): ','飞书拒绝（HTTP {status}）：',{status:st2+(d2?.code?' '+d2.code:'')})+String(d2?.msg||e2?.message||'').slice(0,200));
     throw e2;
    });
   }
   if (st && st < 500 && st !== 429 && !RATE_LIMITED.has(d?.code)) throw refused(tr('Feishu rejected the request (HTTP {status}): ','飞书拒绝（HTTP {status}）：',{status:st+(d?.code?' '+d.code:'')})+String(d?.msg||e?.message||'').slice(0,200));
   throw e;
  });
  if (r.code !== 0 && !RATE_LIMITED.has(r.code) && canFallback(r)) {
   return unwrap(await createDirect(payload).catch((e2: any) => {
    const st2 = e2?.response?.status, d2 = e2?.response?.data;
    if (st2 && st2 < 500 && st2 !== 429 && !RATE_LIMITED.has(d2?.code)) throw refused(tr('Feishu rejected the request (HTTP {status}): ','飞书拒绝（HTTP {status}）：',{status:st2+(d2?.code?' '+d2.code:'')})+String(d2?.msg||e2?.message||'').slice(0,200));
    throw e2;
   }));
  }
  return unwrap(r);
 };
 const carded = await sendCard(c, o, origin, files, send);
 if (carded) {
  if (carded.id) confirmCard?.();
  return carded.id;
 }
 const chunks: string[] = o.body.trim() ? splitMessage(o.body, MESSAGE_CHARS) : [];
 // Attachments go up as Herald's own image/file resources, then follow the text.
 const uploads: any[] = [], failed: string[] = [];
 for (const f of files) {
  try { uploads.push(await uploadAttachment(client, f, roots)); }
  catch (e: any) { failed.push(`${f.name}（${String(e?.response?.data?.msg || e?.message || e).slice(0, 120)}）`); }
 }
 if (failed.length) chunks.push(tr('Could not upload attachments: ','附件未能上传：')+failed.join(tr(', ','、')));
 const fillEmptyMentions = (appId: string, text: string) => text.replace(/<at\s+user_id="([^"]+)"\s*>\s*<\/at>/g, (m, uid) => {
  const row: any = db.prepare('SELECT name FROM agents WHERE app_id=? AND open_id=?').get(appId, uid);
  return row?.name ? `<at user_id="${uid}">${row.name}</at>` : m;
 });
 // Send text chunks FIRST so the main text anchors a new topic and every follow-up chunk / attachment lands in that same thread.
 for (let i = 0; i < chunks.length; i++) {
  const filled = fillEmptyMentions(c.appId, chunks[i]);
  const payload = {content: JSON.stringify({zh_cn: {content: [[{tag: 'md', text: filled}]]}}), msg_type: 'post', uuid: i ? `${o.id}-${i}` : o.id};
  const sent = await send(payload);
  platformId = platformId || sent.message_id || null;
  const recordedOrigin = anchorMessageId
   ? {...origin, messageId: anchorMessageId, threadId: origin.threadId || anchorThreadId || sent.thread_id || null}
   : origin;
  recordSent(c, recordedOrigin, sent, filled);
  if (shouldAnchorGroup && !anchorMessageId && sent.message_id) {
   anchorMessageId = String(sent.message_id);
   anchorThreadId = sent.thread_id ? String(sent.thread_id) : null;
  }
 }
 for (let u = 0; u < uploads.length; u++) {
  const sent = await send({...uploads[u], uuid: `${o.id}-f${u}`});
  platformId = platformId || sent.message_id || null;
  if (shouldAnchorGroup && !anchorMessageId && sent.message_id) {
   anchorMessageId = String(sent.message_id);
   anchorThreadId = sent.thread_id ? String(sent.thread_id) : null;
  }
 }
 return platformId;
}

/** Splits text at a paragraph break, else a line break, in the second half of each piece; at most MAX_MESSAGES pieces. */
function splitMessage(text: string, size: number) {
 const out: string[] = [];
 let rest = text || ' ';
 while (rest.length > size) {
  let cut = rest.lastIndexOf('\n\n', size);
  if (cut < size * 0.5) cut = rest.lastIndexOf('\n', size);
  if (cut < size * 0.5) cut = size;
  out.push(rest.slice(0, cut));
  rest = rest.slice(cut).replace(/^\n+/, '');
 }
 out.push(rest);
 return out.slice(0, MAX_MESSAGES);
}

/** Bot identity lookup: retried every 10 minutes, up to 144 times (a day). */
const LOOKUP_RETRY_MS = 600000, LOOKUP_TRIES = 144;
/** How many other-bot events per connection are logged (to see what the include_bot scope delivers). */
const LOGGED_BOT_EVENTS = 5;

export default defineChannel({
 id: 'feishu',
 cards: ['supersede','close','subtitle','image','timeline','buttons','buttonLayout','text','select','multiSelect','checkbox'],
 get label(){return tr('Feishu bot','飞书机器人');},
 get appName(){return tr('Feishu','飞书');},
 get description(){return tr('Workspace bot with live messages and reaction receipts. The supervisor handles owner DMs.','公司的飞书机器人：长连接收消息，表情作回执，监督机器人承载本人私聊和全局群。');},
 scenes: {primary: true},
 globalGroups: true,
 threads: true,
 ownerDM: true,
 // A bot's Feishu CLI login and pending user authorization belong to that app and go with it.
 config: {secrets: ['appSecret'], linked: ['feishu_cli', 'feishu_auth'], save: 'bot'},
 card: (c, message) => ({
  configured: !!c,
  problem: c && !c.ownerId ? tr('Enter the owner’s Open ID.','未填写本人 Open ID') : message && /失败|未能|failed|could not|unable/i.test(message) ? message : '',
  idle: tr('Enabled','已启用'),
 }),
 async start(space, c, ctx) {
  // A message for this bot, if its connection is still the one configured (a replaced app's late events are dropped).
  const handle = async (configSpace: string, config: any, m: Inbound, x: any) => {
   const cur = credential(configSpace, 'feishu');
   if (!cur?.enabled || cur.appId !== config.appId) return;
   await ctx.receive(m, x);
  };

  const infoClient = larkClient(c);
  // Keep the last verified identity for mention matching until the next successful lookup.
  let stopped = false;
  const known: any = (getSetting('botIdentity', {}) as any)[c.appId] || {};
  const meta = {openId: String(known.openId || ''), name: String(known.name || AGENT)};
  botMeta.set(c.appId, meta);
  const lookup = async (left: number) => {
   try {
    const info: any = await infoClient.request({method: 'GET', url: 'https://open.feishu.cn/open-apis/bot/v3/info'});
    const bot = info.bot || info.data?.bot || {};
    if (!bot.open_id) throw new Error('reply has no open_id: ' + JSON.stringify(info).slice(0, 120));
    meta.openId = bot.open_id;
    meta.name = bot.app_name || meta.name;
    const all: any = getSetting('botIdentity', {});
    if (all[c.appId]?.openId !== meta.openId || all[c.appId]?.name !== meta.name) {
     all[c.appId] = {openId: meta.openId, name: meta.name, updated: now()};
     setSetting('botIdentity', all);
    }
   } catch (e: any) {
    ctx.status(tr('Could not identify the bot ({error}). {fallback} Retrying in 10 minutes.','未能读取机器人身份（{error}）：{fallback}，10 分钟后自动重试',{error:String(e?.message || e).slice(0,160),fallback:meta.openId?tr('Using the previous bot ID for mentions.','先用上次记下的身份认 @'):tr('Group mentions are temporarily unavailable.','群里的 @ 暂时认不出')}));
    if (left > 0) setTimeout(() => { if (!stopped) void lookup(left - 1); }, LOOKUP_RETRY_MS).unref();
   }
  };
  await lookup(LOOKUP_TRIES);
  const lark = loadLark();
  const ws = new lark.WSClient({appId: c.appId, appSecret: c.appSecret, loggerLevel: lark.LoggerLevel.error});
  let botEvents = 0;

  const current = () => {
   const live = credential(space, 'feishu');
   return !stopped && live?.enabled && live.appId === c.appId;
  };
  const isBlockedChatRow = (chatId: string) => {
   const row: any = db.prepare('SELECT kind, space_id FROM chats WHERE app_id=? AND chat_id=?').get(c.appId, chatId);
   return !!row && (row.kind === 'p2p' || row.space_id !== space);
  };
  const onMessage = async (data: any) => {
   if (!current()) return;
   const m = data.message || {}, s = data.sender || {};
   if (!['user', 'app', 'bot'].includes(s.sender_type)) return;
   const isBot = s.sender_type !== 'user';
   if (isBot && botEvents++ < LOGGED_BOT_EVENTS) console.log('[feishu bot event]', space, JSON.stringify(s).slice(0, 300));
   const mentions = m.mentions || [];
   const text = contentText(m.message_type, m.content, mentions);
   if (!text) return;
   // Other bots' messages come as sender_type 'bot' with the include_bot scopes (im:message.group_msg.include_bot:read).
   const senderId = s.sender_id?.open_id || s.sender_id?.app_id || s.sender_id?.union_id || '';
   const known = await senderName(c, senderId, m.chat_id, isBot);
   const inbound: Inbound = {
    messageId: m.message_id, chatId: m.chat_id, senderId, senderName: known, senderType: isBot ? 'app' : s.sender_type, text,
    mentions: mentions.map((x: any) => x.id?.open_id).filter(Boolean), replyTo: m.parent_id || null, threadId: m.thread_id || null,
    created: m.create_time ? new Date(Number(m.create_time)).toISOString() : now(),
    isPrivate: m.chat_type === 'p2p', source: 'event', system: m.message_type === 'system',
   };
   const recorded = (_row: any, fresh: boolean) => {
    if (!fresh || m.chat_type !== 'group' || !FEISHU_CHAT_ID_RE.test(String(m.chat_id || '')) || !current()) return;
    // Feishu only pushes im.message.receive_v1 for groups the bot is currently in; keep membership live for fresh messages even when polling is off.
    const existing: any = db.prepare('SELECT kind, space_id, member FROM chats WHERE app_id=? AND chat_id=?').get(c.appId, m.chat_id);
    if (!existing || (existing.kind !== 'p2p' && existing.space_id === space && !existing.member)) {
     registerChat(c.appId, space, m.chat_id, {kind: 'group', member: 1});
    }
   };
   await handle(space, c, inbound, {self: meta.openId, recorded}).catch((e: any) => {
    ctx.status(tr('Message processing failed. Check the event log.','消息处理失败，请查看运行事件'));
    event('error', String(e?.message).slice(0, 300), space);
   });
  };
  const comments = documentComments(ctx, infoClient, c.appId, () => meta.openId);
  const taps = cardActions(space, c.appId, ctx, () => meta.openId, (id, card) => patchCard(c, id, card));
  const replay = () => {
   if (current()) void taps.replay().catch(() => event('error', tr('Could not replay queued card actions.','恢复卡片操作失败'), space));
  };
  replay();
  const retry = setInterval(replay, 30000).unref();
  const dispatcher = new lark.EventDispatcher({}).register({
   'drive.notice.comment_add_v1': async d => { if (current()) await comments(d); },
   'im.message.receive_v1': onMessage,
   'im.message.message_read_v1': async () => {},
   'im.message.reaction.created_v1': async (d: any) => {
    const e = d?.reaction_type?.emoji_type;
    if (e) console.log('[reaction]', space, e, d?.user_id?.open_id || '', d?.message_id || '');
   },
   'im.message.reaction.deleted_v1': async () => {},
   // Chat upkeep from events (free) instead of re-listing chats: membership, renames, disbanding, recalls.
   'im.chat.member.bot.added_v1': async (d: any) => {
    const chatId = String(d?.chat_id || '');
    if (!current() || !FEISHU_CHAT_ID_RE.test(chatId) || isBlockedChatRow(chatId)) return;
    const eventName = typeof d?.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 200) : undefined;
    registerChat(c.appId, space, chatId, {name: eventName, kind: 'group', member: 1});
    if (!eventName) {
     void withTimeout(infoClient.im.chat.get({path: {chat_id: chatId}}), RESOLVE_CHAT_TIMEOUT_MS)
      .then((r: any) => {
       if (r?.code !== 0 || !current()) return;
       const name = typeof r?.data?.name === 'string' ? r.data.name.trim().slice(0, 200) : '';
       if (!name) return;
       const live: any = db.prepare('SELECT kind, space_id, name FROM chats WHERE app_id=? AND chat_id=?').get(c.appId, chatId);
       if (live && live.kind === 'group' && live.space_id === space && !String(live.name || '').trim()) {
        registerChat(c.appId, space, chatId, {name});
       }
      })
      .catch(() => {});
    }
   },
   'im.chat.member.bot.deleted_v1': async (d: any) => {
    const chatId = String(d?.chat_id || '');
    if (!current() || !FEISHU_CHAT_ID_RE.test(chatId) || isBlockedChatRow(chatId)) return;
    registerChat(c.appId, space, chatId, {member: 0});
   },
   'im.chat.disbanded_v1': async (d: any) => {
    const chatId = String(d?.chat_id || '');
    if (!current() || !FEISHU_CHAT_ID_RE.test(chatId) || isBlockedChatRow(chatId)) return;
    registerChat(c.appId, space, chatId, {member: 0});
   },
   'im.chat.updated_v1': async (d: any) => {
    const chatId = String(d?.chat_id || '');
    const name = typeof d?.after_change?.name === 'string' ? d.after_change.name.trim().slice(0, 200) : '';
    if (!current() || !FEISHU_CHAT_ID_RE.test(chatId) || !name || isBlockedChatRow(chatId)) return;
    registerChat(c.appId, space, chatId, {name});
   },
   'im.message.recalled_v1': async (d: any) => {
    if (current() && d?.message_id) db.prepare("UPDATE chat_messages SET text='[已撤回]' WHERE app_id=? AND message_id=?").run(c.appId, d.message_id);
   },
   // A button on one of Herald's cards (批准 / 拒绝): answered within Feishu's 3 s with a toast and the redrawn card.
   'card.action.trigger': async (d: any) => {
    if (!current()) return;
    try { return await taps.onCardAction(d); }
    catch {
     event('error', tr('Card action failed.','卡片按钮处理失败'), space);
     return {toast: {type: 'error', content: tr('Could not process this action. Reply with a text message.','没能处理，请直接回复文字')}};
    }
   },
  });
  const stop = {stop: () => { stopped = true; clearInterval(retry); ws.close({force: true}); }};
  void ws.start({eventDispatcher: dispatcher})
   .then(() => ctx.status(tr('Connected. Waiting for events.','长连接已启动，等待平台事件')))
   .catch(() => ctx.status(tr('Connection failed. Check the app settings and event subscriptions.','连接失败，请检查应用配置与事件订阅')));
  return stop;

 },
 deliver: (c, origin, o, files, roots, confirmCard) => withLocale(cardLocale(origin),()=>sendFeishu(c, origin, o, files, roots, confirmCard)),
 idempotentDelivery: true,
 ...reactions(larkClient),
 // A card the bot sent, redrawn in place (a running digest): Feishu patches cards sent with update_multi.
 redraw: async (c, messageId, o) => {
  const card = cardFor(o, JSON.parse(o.origin || '{}'));
  if (!card) throw new Error(tr('Only card messages can be updated.','这条消息不是卡片，不能更新'));
  await patchCard(c, messageId, card);
 },
 // The app's own messages: the bot may take them back itself (the owner's identity can't unless he admins the group).
 unsend: async (c, messageId) => {
  const r: any = await larkClient(c).im.message.delete({path: {message_id: messageId}});
  if (r?.code !== 0) throw new Error(tr('Feishu recall failed: ','飞书撤回失败：')+(r?.msg || r?.code));
 },
 // Live bot-membership probe for channelSetup.refreshGroup and send_message(chatId=...) cache misses.
 resolveChat: async (c, _space, chatId) => {
  if (!c?.appId || !c?.appSecret || !FEISHU_CHAT_ID_RE.test(String(chatId || ''))) return null;
  const deadline = Date.now() + RESOLVE_CHAT_TIMEOUT_MS;
  const remaining = () => {
   const left = deadline - Date.now();
   if (left <= 0) throw new Error('timeout');
   return left;
  };
  try {
   const client = larkClient(c);
   const r: any = await withTimeout(client.im.chatMembers.isInChat({path: {chat_id: chatId}}), remaining());
   if (r?.code !== 0 || typeof r?.data?.is_in_chat !== 'boolean') return null;
   if (!r.data.is_in_chat) return {member: false};
   // Confirm via im.chat.get that this chat is actually a group/topic (never promote a 1:1 p2p DM to a group).
   const info: any = await withTimeout(client.im.chat.get({path: {chat_id: chatId}}), remaining());
   if (info?.code !== 0 || !info?.data) return null;
   if (info.data.chat_status && info.data.chat_status !== 'normal') return {member: false};
   const mode = String(info.data.chat_mode || '').toLowerCase();
   if (mode === 'p2p') return {member: false};
   if (mode !== 'group' && mode !== 'topic') return null;
   const name = typeof info.data.name === 'string' && info.data.name.trim() ? info.data.name.trim().slice(0, 200) : undefined;
   return {member: true, ...(name ? {name} : {})};
  } catch {
   return null;
  }
 },
 poll: ({receive}) => pollChats(async (space: string, config: any, m: Inbound, meta: any) => {
  const cur = credential(space, 'feishu');
  if (!cur?.enabled || cur.appId !== config.appId) return;
  await receive(space, config, m, {self: meta.openId});
 }),
 // lark-cli for the agent: risk from the command (read / write / higher), ordinary daily work for delegated members.
 tools: {lark: {
  run: (w, b) => larkTool(w, b),
  daily: true,
  risk: async (w, b) => {
   if (!Array.isArray(b.args)) return 'read';
   const origin = JSON.parse(w.task.origin);
   const space = w.space_id === 'private' ? (b.spaceId || origin.configSpace || 'private') : w.space_id;
   if (origin.test) await checkTestDelivery(space, b.args);
   return larkRisk(space, b.args);
  },
 }},
 configView: async (space, c, refresh) => ({receive: await feishuReceive(space, c.appId, refresh)}),
 preload: (t, origin, home) => preloadFeishu(t, origin, home),
 routes: feishuRoutes,
});
