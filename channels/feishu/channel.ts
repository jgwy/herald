// Feishu (Lark): company bots. Events arrive over the SDK's long connection; groups whose app lacks the include_bot
// scope are also read by a periodic poll (pollChats). Reactions are the pick-up signal; the owner's supervisor bot hosts
// his private chat and global-entry groups. Dashboard routes: routes.ts. The agent's Feishu tool (lark-cli): lark.ts.
// Messages to people that have a structured form or choices go as cards (cards.ts); button taps arrive as
// card.action.trigger callbacks on the same long connection.
//
// Entry point: the default export (the channel definition): start (bot identity + long connection + event handlers),
// deliver (sendFeishu), react, poll, the lark tool, the config view, preload and routes.
import * as lark from '@larksuiteoapi/node-sdk';
import {createReadStream, fstatSync} from 'node:fs';
import {db, hash, now, getSetting, setSetting, event, collabSettings, credential, record, registerChat, openFileIn, defineChannel, refused, AGENT, type Inbound} from '../../core/sdk.ts';
import {contentText, pollChats, botMeta, feishuReceive} from './feishu.ts';
import {preloadFeishu} from './attachments.ts';
import {feishuRoutes} from './routes.ts';
import {checkTestDelivery, larkTool, larkRisk} from './tool.ts';
import {cardFor, onCardAction, TAP_PREFIX} from './cards.ts';
// One SDK client per bot, so its tenant token is cached instead of fetched again for every message and reaction.
const clients = new Map<string, any>();

// Events carry no sender name, only the open_id. A first-time sender used to reach the task nameless until polling filled
// the name in later; the model then guessed a person (and could file a request under another member's name). Unknown
// people are looked up in the chat's member list (the bot's own im:chat read) and every member's name is cached.
const memberReads = new Map<string, number>();
const MEMBER_READ_GAP_MS = 10 * 60e3;
async function senderName(c: any, openId: string, chatId: string, isBot: boolean): Promise<string> {
 const cached = () => (db.prepare('SELECT name FROM agents WHERE app_id=? AND open_id=?').get(c.appId, openId) as any)?.name || '';
 if (cached() || isBot || !openId || !chatId) return cached();
 const key = c.appId + ':' + chatId;
 if (Date.now() - (memberReads.get(key) || 0) < MEMBER_READ_GAP_MS) return '';
 memberReads.set(key, Date.now());
 try {
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
   const r: any = await larkClient(c).im.chatMembers.get({path: {chat_id: chatId}, params: {member_id_type: 'open_id', page_size: 100, ...(pageToken ? {page_token: pageToken} : {})}});
   for (const x of r?.data?.items || []) {
    if (x.member_id && x.name) db.prepare("INSERT INTO agents(app_id,open_id,name,kind,seen,messages) VALUES(?,?,?,'person',?,0) ON CONFLICT(app_id,open_id) DO UPDATE SET name=excluded.name").run(c.appId, x.member_id, x.name, now());
   }
   if (!r?.data?.has_more) break;
   pageToken = r.data.page_token;
  }
 } catch (e: any) { console.log('[feishu members]', String(e?.message || e).slice(0, 200)); }
 return cached();
}
function larkClient(c: any) {
 const key = c.appId + ':' + hash(String(c.appSecret));
 let client = clients.get(key);
 if (!client) {
  client = new lark.Client({appId: c.appId, appSecret: c.appSecret, loggerLevel: lark.LoggerLevel.error});
  clients.set(key, client);
 }
 return client;
}

// Pick-up signal: a reaction on the message Herald took (狗头 by default); 收到/好的 get Get, greetings/thanks/praise 红心眼. Falls back to OnIt if Feishu rejects the emoji.
const rejectedEmoji = new Set<string>();
async function react(c: any, messageId: string, emoji = collabSettings().ackEmoji || 'GLANCE'): Promise<boolean> {
 // A card tap has no message of its own; the card shows the outcome instead.
 if (String(messageId).startsWith(TAP_PREFIX)) return false;
 const use = rejectedEmoji.has(emoji) ? 'OnIt' : emoji;
 try {
  const client = larkClient(c);
  const r: any = await client.im.messageReaction.create({path: {message_id: messageId}, data: {reaction_type: {emoji_type: use}}});
  if (r?.code !== 0) throw new Error(String(r?.msg || r?.code));
  return true;
 } catch (e: any) {
  const detail = String(e?.response?.data?.msg || e?.message || '').slice(0, 160);
  if (use !== 'OnIt' && await react(c, messageId, 'OnIt')) {
   rejectedEmoji.add(emoji);
   event('collab', `飞书不接受表情 ${emoji}（${detail}），已改用 OnIt；可在群协作设置里换成其他表情代码`);
   return true;
  }
  if (use === 'OnIt' && emoji === 'OnIt') event('collab', '添加表情失败，机器人可能缺少 im:message.reactions:write_only 权限：' + detail);
  return false;
 }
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
   if (!key) throw new Error('图片上传失败');
   return {msg_type: 'image', content: JSON.stringify({image_key: key})};
  }
  const r: any = await client.im.file.create({data: {file_type: FILE_TYPE[ext] || 'stream', file_name: f.name, file: stream}});
  const key = r?.file_key || r?.data?.file_key;
  if (!key) throw new Error('文件上传失败');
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
  event('delivery', '卡片没发出去，已改发文字：' + String(e?.response?.data?.msg || e?.message || e).slice(0, 200), null, o.task_id || null);
  return null;
 }
}

async function sendFeishu(c: any, origin: any, o: any, files: {path: string, name: string}[], roots: string[]) {
 const client = larkClient(c);
 let platformId: string | null = null;
 const inThread = !!origin.threadId || !!origin.inThread;
 // A reply to a message that already has a topic lands in that topic whatever reply_in_thread says, so a reply meant
 // for the group goes out as a fresh message instead.
 const hasTopic = async () => {
  const sentInTopic = db.prepare("SELECT 1 FROM outbox WHERE id!=? AND status='sent' AND json_extract(origin,'$.messageId')=? AND json_extract(origin,'$.inThread')=1 LIMIT 1")
   .get(o.id, origin.messageId);
  if (sentInTopic) return true;
  try {
   const r: any = await client.im.message.get({path: {message_id: origin.messageId}});
   return !!(r?.data?.items?.[0]?.thread_id);
  } catch { return false; }
 };
 const reply = !!origin.messageId && (inThread || !origin.chatId || !(await hasTopic()));
 const post = (payload: any): Promise<any> => reply
   ? client.im.message.reply({path: {message_id: origin.messageId}, data: {...payload, reply_in_thread: inThread}})
   : client.im.message.create({
    params: {receive_id_type: origin.chatId ? 'chat_id' : 'open_id'},
    data: {...payload, receive_id: origin.chatId || origin.openId},
   });
 const send = async (payload: any) => {
  const r: any = await post(payload).catch((e: any) => {
   // An HTTP 4xx (not 429) is the platform's answer; no response, 5xx and rate limits are not.
   const st = e?.response?.status, d = e?.response?.data;
   if (st && st < 500 && st !== 429 && !RATE_LIMITED.has(d?.code)) throw refused(`飞书拒绝（HTTP ${st}${d?.code ? ' ' + d.code : ''}）：${String(d?.msg || e?.message || '').slice(0, 200)}`);
   throw e;
  });
  if (r.code !== 0) {
   if (RATE_LIMITED.has(r.code)) throw new Error(`飞书限流（${r.code}）`);
   throw refused(`飞书拒绝（${r.code}）：${String(r.msg || '').slice(0, 200)}`);
  }
  return r.data || {};
 };
 const carded = await sendCard(c, o, origin, files, send);
 if (carded) return carded.id;
 const chunks: string[] = o.body.trim() ? splitMessage(o.body, MESSAGE_CHARS) : [];
 // Attachments go up as Herald's own image/file resources, then follow the text.
 const uploads: any[] = [], failed: string[] = [];
 for (const f of files) {
  try { uploads.push(await uploadAttachment(client, f, roots)); }
  catch (e: any) { failed.push(`${f.name}（${String(e?.response?.data?.msg || e?.message || e).slice(0, 120)}）`); }
 }
 if (failed.length) chunks.push(`附件未能上传：${failed.join('、')}`);
 for (let u = 0; u < uploads.length; u++) {
  const sent = await send({...uploads[u], uuid: `${o.id}-f${u}`});
  platformId = platformId || sent.message_id || null;
 }
 for (let i = 0; i < chunks.length; i++) {
  const payload = {content: JSON.stringify({zh_cn: {content: [[{tag: 'md', text: chunks[i]}]]}}), msg_type: 'post', uuid: i ? `${o.id}-${i}` : o.id};
  const sent = await send(payload);
  platformId = platformId || sent.message_id || null;
  recordSent(c, origin, sent, chunks[i]);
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
 label: '飞书机器人',
 appName: '飞书',
 description: '公司的飞书机器人：长连接收消息，表情作回执，监督机器人承载本人私聊和全局群。',
 scenes: {primary: true},
 globalGroups: true,
 threads: true,
 ownerDM: true,
 // A bot's Feishu CLI login and pending user authorization belong to that app and go with it.
 config: {secrets: ['appSecret'], linked: ['feishu_cli', 'feishu_auth'], save: 'bot'},
 card: (c, message) => ({
  configured: !!c,
  problem: c && !c.ownerId ? '未填写本人 Open ID' : message && /失败|未能/.test(message) ? message : '',
  idle: '已启用',
 }),
 async start(space, c, ctx) {
  // A message for this bot, if its connection is still the one configured (a replaced app's late events are dropped).
  const handle = async (configSpace: string, config: any, m: Inbound, x: any) => {
   const cur = credential(configSpace, 'feishu');
   if (!cur?.enabled || cur.appId !== config.appId) return;
   await ctx.receive(m, x);
  };

  const infoClient = new lark.Client({appId: c.appId, appSecret: c.appSecret, loggerLevel: lark.LoggerLevel.error});
  // The bot's own open_id is how group @mentions are recognised. One failed lookup at start used to leave it empty until
  // the next restart, so @Herald in that company went unanswered meanwhile (the error swallowed). Now: the last
  // known identity is kept in settings and used meanwhile, the error is shown, and the lookup retries every 10 minutes.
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
    ctx.status(`未能读取机器人身份（${String(e?.message || e).slice(0, 160)}）：${meta.openId ? '先用上次记下的身份认 @' : '群里的 @ 暂时认不出'}，10 分钟后自动重试`);
    if (left > 0) setTimeout(() => { if (!stopped) void lookup(left - 1); }, LOOKUP_RETRY_MS).unref();
   }
  };
  await lookup(LOOKUP_TRIES);
  const ws = new lark.WSClient({appId: c.appId, appSecret: c.appSecret, loggerLevel: lark.LoggerLevel.error});
  let botEvents = 0;

  const onMessage = async (data: any) => {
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
   await handle(space, c, inbound, {self: meta.openId}).catch((e: any) => {
    ctx.status('消息处理失败，请查看运行事件');
    event('error', String(e?.message).slice(0, 300), space);
   });
  };
  const dispatcher = new lark.EventDispatcher({}).register({
   'im.message.receive_v1': onMessage,
   'im.message.message_read_v1': async () => {},
   'im.message.reaction.created_v1': async (d: any) => {
    const e = d?.reaction_type?.emoji_type;
    if (e) console.log('[reaction]', space, e, d?.user_id?.open_id || '', d?.message_id || '');
   },
   'im.message.reaction.deleted_v1': async () => {},
   // Chat upkeep from events (free) instead of re-listing chats: membership, renames, disbanding, recalls.
   'im.chat.member.bot.added_v1': async (d: any) => { if (d?.chat_id) registerChat(c.appId, space, d.chat_id, {name: d.name || undefined, kind: 'group', member: 1}); },
   'im.chat.member.bot.deleted_v1': async (d: any) => { if (d?.chat_id) registerChat(c.appId, space, d.chat_id, {member: 0}); },
   'im.chat.disbanded_v1': async (d: any) => { if (d?.chat_id) registerChat(c.appId, space, d.chat_id, {member: 0}); },
   'im.chat.updated_v1': async (d: any) => {
    const name = d?.after_change?.name;
    if (d?.chat_id && name) registerChat(c.appId, space, d.chat_id, {name});
   },
   'im.message.recalled_v1': async (d: any) => {
    if (d?.message_id) db.prepare("UPDATE chat_messages SET text='[已撤回]' WHERE app_id=? AND message_id=?").run(c.appId, d.message_id);
   },
   // A button on one of Herald's cards (批准 / 拒绝): answered within Feishu's 3 s with a toast and the redrawn card.
   'card.action.trigger': async (d: any) => {
    const inject = (m: Inbound, x: any) => handle(space, c, m, x);
    try { return await onCardAction(c, d, meta.openId, inject); }
    catch (e: any) {
     event('error', '卡片按钮处理失败：' + String(e?.message).slice(0, 300), space);
     return {toast: {type: 'error', content: '没能处理，请直接回复文字'}};
    }
   },
  });
  const stop = {stop: () => { stopped = true; ws.close({force: true}); }};
  void ws.start({eventDispatcher: dispatcher})
   .then(() => ctx.status('长连接已启动，等待平台事件'))
   .catch(() => ctx.status('连接失败，请检查应用配置与事件订阅'));
  return stop;

 },
 deliver: (c, origin, o, files, roots) => sendFeishu(c, origin, o, files, roots),
 idempotentDelivery: true,
 react: (c, messageId, emoji) => react(c, messageId, emoji),
 // A card the bot sent, redrawn in place (a running digest): Feishu patches cards sent with update_multi.
 redraw: async (c, messageId, o) => {
  const card = cardFor(o, JSON.parse(o.origin || '{}'));
  if (!card) throw new Error('这条消息不是卡片，不能更新');
  const r: any = await larkClient(c).im.message.patch({path: {message_id: messageId}, data: {content: JSON.stringify(card)}});
  if (r?.code !== 0) throw new Error(`飞书更新卡片失败：${r?.msg || r?.code}`);
 },
 // The app's own messages: the bot may take them back itself (the owner's identity can't unless he admins the group).
 unsend: async (c, messageId) => {
  const r: any = await larkClient(c).im.message.delete({path: {message_id: messageId}});
  if (r?.code !== 0) throw new Error(`飞书撤回失败：${r?.msg || r?.code}`);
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
