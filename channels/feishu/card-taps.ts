// A callback is single-use per outbox row. Claim it before any await. Only the validated, sealed input
// survives a restart. The in-flight set is shared across reconnects, and completed rows keep no form data.
import {t as tr, getLocale, withLocale, localeForOrigin} from '../../core/sdk.ts';
import {db, credential, event, now, seal, unseal, hash, isOwnerDestination, choiceKind, choicesOf, choiceState,
 currentChannelRecipient, parseCardValues, type ChannelContext} from '../../core/sdk.ts';
import {cardLocale, closedCard, closureLabel, formName, richOf, settledCard, submittedCard, SETTLED_LABEL, TAP_PREFIX, MAX_REPLY_BUTTONS} from './cards.ts';

db.exec(`CREATE TABLE IF NOT EXISTS feishu_card_taps(
 outbox TEXT PRIMARY KEY REFERENCES outbox(id) ON DELETE CASCADE, space TEXT, app TEXT, payload TEXT, retry_at INTEGER);
 CREATE INDEX IF NOT EXISTS feishu_pending_taps ON feishu_card_taps(space,app,retry_at) WHERE payload IS NOT NULL`);
const active = new Set<string>();
const RETRY_MS = 30_000;
const RETRY_WINDOW_MS = 60 * 60_000;
const MAX_ATTEMPTS = 8;
type Submission = {tap: Tap; version: string; created: number; attempts: number};
type Answer = {toast: {type: string; content: string}; card?: {type: string; data: any}};
const toast = (type: string, content: string): Answer => ({toast: {type, content}});
const error = (content: string) => toast('error', content);
const pending = () => toast('info', tr('Received. Processing…','已收到，正在处理'));
function redraw(type: string, content: string, card: any): Answer {
 return card ? {...toast(type, content), card: {type: 'raw', data: card}} : toast(type, content);
}

type Tap = {
 messageId: string; chatId: string; senderId: string; tenantId?: string; unionId?: string;
 choice?: string; reply?: number; name?: string; fields?: unknown;
};

export function cardActions(space: string, appId: string, ctx: ChannelContext, self: () => string,
 patch: (messageId: string, card: any) => Promise<void>) {
 function prepare(o: any, tap: Tap) {
  const c = credential(space, 'feishu');
  const {messageId, chatId, senderId, tenantId, unionId} = tap;
  const origin = JSON.parse(o.origin);
  if (!c?.enabled || c.appId !== appId || origin.appId !== appId || origin.platform !== 'feishu' ||
      origin.configSpace !== space || !origin.isPrivate || origin.test || o.status !== 'sent' ||
      o.platform_message_id !== messageId || !chatId || !senderId) return error(tr('Message not found.','找不到这条消息'));
  if (!currentChannelRecipient(origin)) return error(tr('Your account or workspace permissions have changed.','成员身份或工作空间权限已变更'));
  const owner = isOwnerDestination(origin);
  if (origin.chatId ? chatId !== origin.chatId : !origin.ownerDM || origin.openId !== senderId) return error(tr('This card belongs to another conversation.','会话不匹配'));
  if (origin.ownerDM && !origin.chatId) {
   const sent = db.prepare('SELECT chat_id FROM chat_messages WHERE app_id=? AND message_id=?').get(appId, messageId);
   if (sent && sent.chat_id !== chatId) return error(tr('This card belongs to another conversation.','会话不匹配'));
  }
  if ((owner && c.ownerId !== senderId) || (!owner && origin.senderType !== 'user') ||
      (origin.senderId || origin.openId) !== senderId) return error(tr('Only the recipient can use this card.','只有收到卡片的人可以操作'));
  const choices = choicesOf(o);
  const r = richOf(o);
  if (o.card_closed && r) return redraw('info',closureLabel(o.card_closed),closedCard(r,o.card_closed));
  if (o.superseded_by && r) return redraw('info', tr('Use the latest card.','请使用最新卡片。'), closedCard(r));
  const identity = {messageId, chatId, senderId, tenantId, unionId};
  if (!choices.length && r?.form) {
   const form = r.form;
   if (tap.name !== formName(o.id, form)) return error(tr('This form has changed. Reopen it to continue.','表单已更新，请重新打开'));
   const values = parseCardValues(form, tap.fields);
   if (!values) return error(tr('Check the form values and try again.','请检查表单内容'));
   return async () => {
    await ctx.submitCardForm(form.extension, {...identity, action: form.action, ...values, outboxId: o.id});
    const label = tr('Submitted','已提交');
    return redraw('success', label, submittedCard(r, label));
   };
  }
  if (tap.fields !== undefined) return error(tr('Form not found.','找不到表单'));
  const inject = (text: string, mention: boolean) => ctx.receive({
   messageId: TAP_PREFIX + o.id, chatId, senderId, senderName: '', senderType: 'user', text,
   mentions: mention ? [self()] : [], replyTo: messageId, threadId: null, created: now(), isPrivate: true, source: 'event',
  }, {self: self(), origin: {messageId}, durableReply: o.id});
  if (choices.length) {
   if (!owner || senderId !== c.ownerId) return error(tr('Only the owner can decide this request.','只有本人可以处理这项请求'));
   const choice = choices.find(x => x.id === tap.choice);
   if (!choice) return error(tr('This option is unavailable.','这张卡片没有这个选项'));
   const before = choiceState(o);
   if (before !== 'open') return redraw('info', getLocale()==='en'?SETTLED_LABEL[before]:'这项请求' + SETTLED_LABEL[before], settledCard(o, before));
   return async () => {
    await inject(choice.text, false);
    const after = choiceState(o);
    if (after === 'open') return error(tr('Could not process this action. Reply with a text message.','没能处理，请直接回复文字'));
    return redraw('success', choiceKind(o.kind)?.labels?.[after] || SETTLED_LABEL[after], settledCard(o, after));
   };
  }
  if (o.error === 'tapped') return toast('info', tr('You have already made a selection.','已经选过了')); // Cards settled on an older server.
  const b = Number.isInteger(tap.reply) && r?.buttons?.slice(0, MAX_REPLY_BUTTONS)[tap.reply!];
  if (!r || !b) return error(tr('This option is unavailable.','这张卡片没有这个选项'));
  return async () => {
   await inject(b.reply, true);
   const label = tr('Selected: ','已选：') + b.label;
   return redraw('success', label, submittedCard(r, label));
  };
 }

 async function run(o: any, handle: () => Promise<Answer>, saved: Submission, background: boolean) {
  active.add(o.id);
  try {
   const answer = await handle();
   db.prepare('UPDATE feishu_card_taps SET payload=NULL WHERE outbox=?').run(o.id);
   const latest=o.card_scope && db.prepare('SELECT superseded_by,card_closed FROM outbox WHERE id=?').get(o.id);
   if (latest?.superseded_by || latest?.card_closed) {
    return toast('info',latest.card_closed?closureLabel(latest.card_closed):tr('Use the latest card.','请使用最新卡片。'));
   }
   if (background && answer.card) {
    await patch(o.platform_message_id, answer.card.data).catch(() => event('error', tr('Action completed, but the card could not be refreshed.','卡片已处理，更新显示失败'), space));
   }
   return answer;
  } catch (cause: any) {
   const status = Number(cause?.statusCode ?? cause?.status);
   const terminal = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
   const retryAt = Date.now() + RETRY_MS * 2 ** saved.attempts;
   if (terminal || saved.attempts + 1 >= MAX_ATTEMPTS || retryAt > saved.created + RETRY_WINDOW_MS) {
    db.prepare('UPDATE feishu_card_taps SET payload=NULL WHERE outbox=?').run(o.id);
    event('error', tr('Card action failed. Retries stopped and submission data was cleared.','卡片操作未完成，已停止重试并清除提交内容'), space);
    return error(tr('Submission failed. Request a fresh card.','提交未完成，请重新获取卡片'));
   }
   const payload = seal({...saved, attempts: saved.attempts + 1});
   db.prepare('UPDATE feishu_card_taps SET payload=?,retry_at=? WHERE outbox=?').run(payload, retryAt, o.id);
   if (!background) event('error', tr('Card action saved. A retry is scheduled.','卡片处理暂时失败，已保留并安排重试'), space);
   return pending();
  } finally { active.delete(o.id); }
 }

 async function onCardAction(d: any) {
  const action = d.action || {}, value = action.value || {};
  const messageId = d.context?.open_message_id || d.open_message_id;
  if (!messageId || d.app_id && d.app_id !== appId) return error(tr('Message not found.','找不到这条消息'));
  const o: any = db.prepare(`SELECT * FROM outbox WHERE platform_message_id=? AND json_extract(origin,'$.appId')=?
   AND json_extract(origin,'$.configSpace')=? AND json_extract(origin,'$.platform')='feishu'`).get(messageId, appId, space);
  if (!o || (action.form_value === undefined && value.outbox !== o.id)) return error(tr('Message not found.','找不到这条消息'));
  const recipient = JSON.parse(o.origin);
  const sender = d.operator?.open_id;
  const locale = sender && (recipient.senderId || recipient.openId) === sender && currentChannelRecipient(recipient)
   ? cardLocale(recipient) : localeForOrigin({configSpace:space},space);
  return withLocale(locale, () => submit(o,d,action,value,messageId));
 }
 async function submit(o:any,d:any,action:any,value:any,messageId:string) {
  const tap: Tap = {
   messageId, chatId: d.context?.open_chat_id || d.open_chat_id, senderId: d.operator?.open_id,
   tenantId: d.operator?.tenant_key || d.tenant_key, unionId: d.operator?.union_id,
   choice: value.choice, reply: value.reply, name: action.name, fields: action.form_value,
  };
  const prepared = prepare(o, tap);
  if (typeof prepared !== 'function') return prepared;
  const submission = {tap, version: version(o), created: Date.now(), attempts: 0};
  const payload = seal(submission);
  const claim = db.prepare('INSERT OR IGNORE INTO feishu_card_taps VALUES(?,?,?,?,?)').run(o.id, space, appId, payload, 0);
  if (!claim.changes) {
   const saved = db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(o.id);
   return saved?.payload ? pending() : toast('info', tr('Already processed.','已经处理过了'));
  }
  // Feishu expects an answer within three seconds. If a handler needs longer, patch the card when it finishes.
  const job = run(o, prepared, submission, false);
  let timer: NodeJS.Timeout;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2200); });
  const answer = await Promise.race([job, timeout]);
  clearTimeout(timer!);
  if (answer) return answer;
  void job.then(result => {
   if (result.card) return patch(messageId, result.card.data);
  }).catch(() => event('error', tr('Action completed, but the card could not be refreshed.','卡片已处理，更新显示失败'), space));
  return pending();
 }
 // A changed card must not route the old click to a different action, choice, or form.
 const version = (o: any) => hash(JSON.stringify([o.id, o.origin, o.kind, o.ref, o.rich, credential(space, 'feishu')?.ownerId]));
 async function replay() {
  const rows = db.prepare(`SELECT o.*, t.payload FROM feishu_card_taps t JOIN outbox o ON o.id=t.outbox
    WHERE t.space=? AND t.app=? AND t.payload IS NOT NULL AND t.retry_at<=? ORDER BY t.retry_at LIMIT 32`).all(space, appId, Date.now());
  await Promise.all(rows.map(o => withLocale(cardLocale(JSON.parse(String(o.origin))),async()=>{
   if (active.has(String(o.id))) return;
   let saved: Submission | undefined;
   try { saved = unseal(String(o.payload)); } catch { /* discard unreadable input */ }
   const prepared = saved && saved.created + RETRY_WINDOW_MS > Date.now()
    && saved.version === version(o) && prepare(o, saved.tap);
   if (typeof prepared === 'function') return run(o, prepared, saved!, true);
   db.prepare('UPDATE feishu_card_taps SET payload=NULL WHERE outbox=?').run(o.id);
   if (prepared && prepared.card) await patch(String(o.platform_message_id), prepared.card.data);
   else event('error', tr('Card action expired or changed. Retries stopped.','卡片操作已失效或过期，已停止重试'), space);
  })));
 }
 return {onCardAction, replay};
}
