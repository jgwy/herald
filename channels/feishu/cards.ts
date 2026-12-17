// Feishu cards (card JSON 2.0) for messages to people. One visual system for every kind: a header with a short title
// coloured by tone (blue info, orange waits on the reader, green done, red failure, yellow warning), short lines, key
// facts as label–value columns, a folded list for the long tail, links as buttons and at most one primary button.
// Only people get cards: the owner's own chats and private chats with a person. Groups (where other agents read along)
// and agents get the plain text; so does every message without a structured form (outbox.rich) or choices.
// Approval requests (choicesOf in core/conversation/choices.ts) get 批准 / 拒绝 buttons. A tap is handed to the normal
// inbound pipeline as the owner's own typed reply ("批准 <code>"), so all checks of a typed reply apply, and the card is
// redrawn with the outcome. Only the owner may tap; a tap on a request already decided (typed, tapped or expired) only
// redraws the card.
// Entry points: cardFor (the card for one outbox row, or null), onCardAction (the card.action.trigger callback), TAP_PREFIX.
import {randomUUID} from 'node:crypto';
import {db, now, isOwnerDestination, choiceKind, choicesOf, choiceState, localTime, type Inbound, type Choice, type ChoiceState, type Received, type RichMessage} from '../../core/sdk.ts';
const TONE_TEMPLATE: Record<string, string> = {info: 'blue', decide: 'orange', done: 'green', fail: 'red', warn: 'yellow'};
const SETTLED_TEMPLATE: Record<ChoiceState, string> = {open: 'orange', approved: 'green', rejected: 'grey', void: 'grey'};
const SETTLED_LABEL: Record<ChoiceState, string> = {open: '待处理', approved: '已批准', rejected: '已拒绝', void: '已失效'};
/** A field value up to this long sits in half a row; a longer one takes the whole row. */
const HALF_FIELD_CHARS = 18;
const MAX_LINES = 40;
const MAX_REPLY_BUTTONS = 6;
const MAX_MORE_LINES = 80;
/** Feishu takes cards up to 30 KB; anything bigger goes as text. */
const MAX_CARD_BYTES = 28000;
/** A tap enters the inbound pipeline as a message with this id prefix (no platform message: nothing to react to). */
export const TAP_PREFIX = 'cardtap-';

// ---- Building blocks ----

const markdown = (content: string, size = 'normal') => ({tag: 'markdown', content, text_size: size});
const plain = (content: string, size = 'normal', color = 'default') => ({tag: 'div', text: {tag: 'plain_text', content, text_size: size, text_color: color}});
const column = (elements: any[], width = 'weighted') => ({tag: 'column', width, ...width === 'weighted' ? {weight: 1} : {}, vertical_spacing: '2px', elements});
const columns = (cols: any[], mode = 'bisect') => ({tag: 'column_set', flex_mode: mode, horizontal_spacing: '12px', columns: cols});

/** A short value (a count, an amount, a status) is shown large, like a dashboard figure; a long one in body text. */
const BIG_VALUE_CHARS = 10;
function field(f: {label: string, value: string}) {
 const v = String(f.value);
 return column([plain(f.label, 'notation', 'grey'), v.length <= BIG_VALUE_CHARS ? markdown(`**${v}**`, 'heading') : plain(v)]);
}

/** Fields two to a row; a long value gets a row of its own. */
function fieldRows(fields: {label: string, value: string}[]) {
 const rows: any[] = [];
 let half: any = null;
 for (const f of fields) {
  const long = String(f.value).length > HALF_FIELD_CHARS;
  if (long) {
   rows.push(columns([field(f)]));
   continue;
  }
  if (!half) {
   half = f;
   continue;
  }
  rows.push(columns([field(half), field(f)]));
  half = null;
 }
 if (half) rows.push(columns([field(half), column([])]));
 return rows;
}

function folded(more: {title: string, lines: string[]}) {
 return {
  tag: 'collapsible_panel',
  expanded: false,
  header: {
   title: markdown(`**${more.title}**`),
   icon: {tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px'},
   icon_position: 'right',
   icon_expanded_angle: -180,
  },
  border: {color: 'grey', corner_radius: '6px'},
  padding: '4px 8px 4px 8px',
  elements: [markdown(more.lines.slice(0, MAX_MORE_LINES).join('\n'))],
 };
}

function choiceButton(c: Choice, outboxId: string) {
 const type = c.id === 'yes' ? 'primary_filled' : 'default';
 return {tag: 'button', text: {tag: 'plain_text', content: c.label}, type, width: 'default', behaviors: [{type: 'callback', value: {outbox: outboxId, choice: c.id}}]};
}

function linkButton(l: {label: string, url: string}, primary: boolean) {
 return {tag: 'button', text: {tag: 'plain_text', content: l.label}, type: primary ? 'primary' : 'default', behaviors: [{type: 'open_url', default_url: l.url}]};
}

function replyButton(b: {label: string}, i: number, outboxId: string) {
 return {tag: 'button', text: {tag: 'plain_text', content: b.label}, type: i === 0 ? 'primary_filled' : 'default', width: 'default',
  behaviors: [{type: 'callback', value: {outbox: outboxId, reply: i}}]};
}

/** Buttons wrap: up to three a row, so six reply options still fit a phone screen. */
const BUTTONS_PER_ROW = 3;
function buttonRows(buttons: any[]) {
 const rows: any[] = [];
 for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) rows.push(columns(buttons.slice(i, i + BUTTONS_PER_ROW).map(b => column([b], 'auto')), 'none'));
 return rows;
}

/** One card from a structured message; buttons: the action row (choices or links), footer: a closing line. */
function renderCard(r: RichMessage, buttons: any[], footer?: string, template?: string) {
 const elements: any[] = [];
 if (r.headline) elements.push(markdown(`**${r.headline}**`, 'heading'));
 if (r.lines?.length) elements.push(markdown(r.lines.slice(0, MAX_LINES).join('\n')));
 if (r.fields?.length) elements.push(...fieldRows(r.fields));
 if (r.more?.lines.length) elements.push(folded(r.more));
 if (buttons.length) elements.push(...buttonRows(buttons));
 if (footer) elements.push(markdown(footer));
 if (r.note) elements.push(plain(r.note, 'notation', 'grey'));
 return {
  schema: '2.0',
  config: {update_multi: true, summary: {content: r.title}},
  header: {title: {tag: 'plain_text', content: r.title}, template: template || TONE_TEMPLATE[r.tone || 'info'], padding: '12px 12px 12px 12px'},
  body: {elements},
 };
}

// ---- What a message shows ----

// Requests to the owner are written as text by the core (approvals.ts, desk.ts); the card shows the same text, with the
// closing "回复…" line as the grey note under the buttons (typing still works).
const REPLY_HINT = /^(回复|直接回复)/;
const CHOICE_TITLE: Record<string, string> = {opapproval: '操作待你批准', approval: '请求待你批准'};
const CHOICE_NOUN: Record<string, string> = {opapproval: '操作', approval: '请求'};
const REMINDER = /^提醒/;
const QUESTION_KINDS = ['ask', 'question'];

function fromBody(body: string, title: string): RichMessage {
 const parts = String(body || '').trim().split(/\n{2,}/);
 const last = parts[parts.length - 1] || '';
 const hinted = parts.length > 1 && REPLY_HINT.test(last);
 const text = hinted ? parts.slice(0, -1) : parts;
 return {title, tone: 'decide', lines: text.join('\n\n').split('\n'), note: hinted ? last : undefined};
}

function richOf(o: any): RichMessage | null {
 if (o.rich) {
  try { return JSON.parse(o.rich); } catch { return null; }
 }
 if (CHOICE_TITLE[o.kind]) {
  const title = REMINDER.test(String(o.body)) ? '提醒：请求还在等你批准' : CHOICE_TITLE[o.kind];
  return fromBody(o.body, title);
 }
 if (QUESTION_KINDS.includes(o.kind)) return fromBody(o.body, '等你回答');
 return null;
}

/** People only: the owner's own chats, or a private chat whose other side is a person. */
function forPeople(origin: any) {
 if (isOwnerDestination(origin)) return true;
 return !!origin?.isPrivate && origin.senderType === 'user';
}

/** The card for one outbox row to this destination, or null to send the plain text. */
export function cardFor(o: any, origin: any) {
 if (!forPeople(origin)) return null;
 const r = richOf(o);
 if (!r) return null;
 const choices = isOwnerDestination(origin) ? choicesOf(o) : [];
 const replies = (r.buttons || []).slice(0, MAX_REPLY_BUTTONS).map((b, i) => replyButton(b, i, o.id));
 const links = (r.links || []).map((l, i) => linkButton(l, !choices.length && !replies.length && i === 0));
 const card = renderCard(r, [...choices.map(c => choiceButton(c, o.id)), ...replies, ...links]);
 if (Buffer.byteLength(JSON.stringify(card)) > MAX_CARD_BYTES) return null;
 return card;
}

/** The same card once its request is decided: the outcome as title and header colour, a closing line, no buttons and
 *  no reply hint. */
function settledCard(o: any, state: ChoiceState) {
 const r = richOf(o);
 if (!r) return null;
 const own = choiceKind(o.kind)?.labels?.[state];
 const label = own || SETTLED_LABEL[state];
 const footer = `**${label}** · ${localTime(new Date(), 16).slice(5)}`;
 // An extension's kind keeps its own title with the outcome after it; approvals become 操作已批准 etc.
 const title = own ? `${r.title}（${label}）` : (CHOICE_NOUN[o.kind] || '') + label;
 return renderCard({...r, title, note: undefined}, [], footer, SETTLED_TEMPLATE[state]);
}

// ---- Taps ----

/** A reply button: the card's reader (the owner, or the person of a private chat) taps; the button's text enters the
 *  pipeline as their own message replying to the card, and the card shows what was chosen. */
async function replyTap(c: any, data: any, value: any, self: string, inject: (m: Inbound, x: Received) => Promise<void>) {
 const operator = data?.operator?.open_id;
 const messageId = data?.context?.open_message_id || data?.open_message_id;
 const chatId = data?.context?.open_chat_id || data?.open_chat_id;
 const o: any = db.prepare('SELECT * FROM outbox WHERE id=?').get(String(value.outbox));
 if (!o || !messageId || o.platform_message_id !== messageId || !chatId) return toast('error', '找不到这条消息');
 const origin = JSON.parse(o.origin || '{}');
 const reader = isOwnerDestination(origin) ? c.ownerId : origin.senderId;
 if (!operator || operator !== reader) return toast('error', '这张卡片的按钮只给收到它的人用');
 const r = richOf(o);
 const b = r?.buttons?.[Number(value.reply)];
 if (!r || !b) return toast('error', '这张卡片没有这个选项');
 if (o.error === 'tapped') return toast('info', '已经选过了');
 db.prepare("UPDATE outbox SET error='tapped' WHERE id=?").run(o.id);
 const tap: Inbound = {
  messageId: TAP_PREFIX + (data.event_id || randomUUID()), chatId, senderId: operator, senderName: '', senderType: 'user', text: b.reply,
  mentions: [self], replyTo: messageId, threadId: null, created: now(), isPrivate: true, source: 'event',
 };
 await inject(tap, {self, origin: {messageId}});
 const chosen = renderCard({...r, buttons: undefined, note: undefined}, [], `**已选：${b.label}** · ${localTime(new Date(), 16).slice(5)}`, 'green');
 return redraw('success', `已选：${b.label}`, chosen);
}


const toast = (type: string, content: string) => ({toast: {type, content}});
function redraw(type: string, content: string, card: any) {
 return card ? {...toast(type, content), card: {type: 'raw', data: card}} : toast(type, content);
}

/** The card.action.trigger callback of one bot (config c). inject: the bot's inbound pipeline. Returns the callback's
 *  answer (a toast, and the redrawn card). */
export async function onCardAction(c: any, data: any, self: string, inject: (m: Inbound, x: Received) => Promise<void>) {
 const value = data?.action?.value || {};
 if (!value.outbox) return undefined;
 if (value.reply !== undefined) return replyTap(c, data, value, self, inject);
 const operator = data?.operator?.open_id;
 const messageId = data?.context?.open_message_id || data?.open_message_id;
 const chatId = data?.context?.open_chat_id || data?.open_chat_id;
 if (!c.ownerId || operator !== c.ownerId) return toast('error', '只有本人可以处理这项请求');
 const o: any = db.prepare('SELECT * FROM outbox WHERE id=?').get(String(value.outbox));
 if (!o || !messageId || o.platform_message_id !== messageId) return toast('error', '找不到这项请求');
 const choice = choicesOf(o).find(x => x.id === value.choice);
 if (!choice || !chatId) return toast('error', '这张卡片没有这个选项');
 const before = choiceState(o);
 if (before !== 'open') return redraw('info', `这项请求${SETTLED_LABEL[before]}`, settledCard(o, before));
 const tap: Inbound = {
  messageId: TAP_PREFIX + (data.event_id || randomUUID()), chatId, senderId: operator, senderName: '', senderType: 'user', text: choice.text,
  mentions: [], replyTo: messageId, threadId: null, created: now(), isPrivate: true, source: 'event',
 };
 // Answers to the tap (已批准 …) reply under the card.
 await inject(tap, {self, origin: {messageId}});
 const after = choiceState(o);
 if (after === 'open') return toast('error', `没能处理，请直接回复「${choice.text}」`);
 return redraw('success', choiceKind(o.kind)?.labels?.[after] || SETTLED_LABEL[after], settledCard(o, after));
}
