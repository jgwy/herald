// Feishu cards (card JSON 2.0) for messages to people. One visual system for every kind: a header with a short title
// coloured by tone (blue info, orange waits on the reader, green done, red failure, yellow warning), short lines, key
// facts as label–value columns, a folded list for the long tail, links as buttons and at most one primary button.
// Only people get cards: the owner's own chats and private chats with a person. Groups (where other agents read along)
// and agents get the plain text; so does every message without a structured form (outbox.rich) or choices.
// Approval requests (choicesOf in core/conversation/choices.ts) get 批准 / 拒绝 buttons. A tap is handed to the normal
// inbound pipeline as the owner's own typed reply ("批准 <code>"), so all checks of a typed reply apply, and the card is
// redrawn with the outcome. Only the owner may tap; a tap on a request already decided (typed, tapped or expired) only
// redraws the card.
// Entry points: cardFor (the card for one outbox row, or null), card-taps.ts (card.action.trigger), TAP_PREFIX.
import {t as tr, getLocale, localeForOrigin, withLocale, hash, isOwnerDestination, choiceKind, choicesOf, localTime, type CardCloseState, type CardForm, type Choice, type ChoiceState, type RichMessage, type TimelineItem} from '../../core/sdk.ts';
const TONE_TEMPLATE: Record<string, string> = {info: 'blue', decide: 'orange', done: 'green', fail: 'red', warn: 'yellow'};
const SETTLED_TEMPLATE: Record<ChoiceState, string> = {open: 'orange', approved: 'green', rejected: 'grey', void: 'grey'};
export const SETTLED_LABEL: Record<ChoiceState, string> = {
 get open(){return tr('Pending','待处理');}, get approved(){return tr('Approved','已批准');},
 get rejected(){return tr('Rejected','已拒绝');}, get void(){return tr('Expired','已失效');},
};
/** A field value up to this long sits in half a row; a longer one takes the whole row. */
const HALF_FIELD_CHARS = 18;
const MAX_LINES = 40;
export const MAX_REPLY_BUTTONS = 6;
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

function folded(more: {title: string, lines: string[]}, literal:boolean) {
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
  elements: [(literal?plain:markdown)(more.lines.slice(0, MAX_MORE_LINES).join('\n'))],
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

/** Buttons wrap: up to three short buttons a row; longer labels stack vertically so mobile never crushes text. */
const BUTTONS_PER_ROW = 3;
const TWO_BTN_MAX_WIDTH = 12;
const THREE_BTN_MAX_WIDTH = 6;

function labelDisplayWidth(text: string): number {
 let width = 0;
 for (const ch of text) {
  const cp = ch.codePointAt(0) || 0;
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || /\p{Mn}/u.test(ch)) continue;
  width += cp >= 0x1100 ? 2 : 1;
 }
 return width;
}

function effectiveButtonLayout(buttons: any[], layout?: RichMessage['buttonLayout']): 'row' | 'column' {
 if (layout === 'row' || layout === 'column') return layout;
 if (buttons.length <= 1) return 'row';
 const maxWidth = Math.max(...buttons.map(b => labelDisplayWidth(String(b?.text?.content || ''))));
 const rowSize = Math.min(buttons.length, BUTTONS_PER_ROW);
 if (rowSize === 2) return maxWidth <= TWO_BTN_MAX_WIDTH ? 'row' : 'column';
 return maxWidth <= THREE_BTN_MAX_WIDTH ? 'row' : 'column';
}

function buttonRows(buttons: any[], layout?: RichMessage['buttonLayout']) {
 const resolved = effectiveButtonLayout(buttons, layout);
 if (resolved === 'column') {
  return buttons.map(b => ({...b, width: 'fill'}));
 }
 const rows: any[] = [];
 for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
  rows.push(columns(buttons.slice(i, i + BUTTONS_PER_ROW).map(b => column([b], 'auto')), 'none'));
 }
 return rows;
}

const markers = {active: '●', done: '✓', pending: '○', failed: '×'};
function timelineRow(item: TimelineItem) {
 const title = plain(markers[item.state || 'pending'] + '  ' + item.label);
 const detail = item.detail ? [plain(item.detail, 'notation', 'grey')] : [];
 const items = (item.items || []).map(text => plain('• ' + text));
 const time = item.time ? [column([plain(item.time, 'notation', 'grey')], 'auto')] : [];
 const badge = item.badge ? [column([plain(item.badge, 'notation')], 'auto')] : [];
 return columns([...time, column([title, ...detail, ...items]), ...badge], 'none');
}

// A form submit sends action.name and action.form_value. Bind the name to the exact field schema and
// handler in this outbox row so an old client cannot submit to a form that replaced it on redraw.
export const formName = (id: string, form: CardForm) => 'submit_' + hash(JSON.stringify([id, form])).slice(0, 24);
function formBlock(id: string, form: CardForm) {
 const inputs: any[] = [];
 for (const field of form.fields) {
  const label = {tag: 'plain_text', content: field.label};
  if (field.type === 'checkbox') {
   inputs.push({tag: 'checker', name: field.name, checked: field.initial ?? false, text: label});
   continue;
  }
  const attrs = {name: field.name, required: !!field.required, width: 'fill',
   ...(field.placeholder ? {placeholder: {tag: 'plain_text', content: field.placeholder}} : {})};
  if (field.type === 'select' || field.type === 'multiSelect') {
   const options = field.options.map(o => ({text: {tag:'plain_text', content:o.label}, value:o.value}));
   inputs.push(plain(field.label), field.type === 'select'
    ? {tag:'select_static', ...attrs, options, initial_option:field.initial}
    : {tag:'multi_select_static', ...attrs, options, selected_values:field.initial});
  } else {
   inputs.push({tag:'input', ...attrs, label, input_type:field.multiline ? 'multiline_text' : 'text', default_value:field.initial});
  }
 }
 const submit = {tag: 'button', name: formName(id, form), form_action_type: 'submit', type: 'primary_filled',
  text: {tag: 'plain_text', content: form.submit || tr('Submit','提交')}};
 return {tag: 'form', name: 'response', elements: [...inputs, submit]};
}

/** One card from a structured message; buttons: the action row (choices or links), footer: a closing line. */
function renderCard(r: RichMessage, buttons: any[], footer?: string, template?: string, formId?: string, literal=false) {
 const elements: any[] = [];
 if (r.image?.key) {
  elements.push({tag:'img', img_key:r.image.key, alt:{tag:'plain_text',content:r.image.alt}, mode:'fit_horizontal'});
  if (r.image.caption) elements.push(plain(r.image.caption,'notation','grey'));
 }
 if (r.headline) elements.push(markdown(`**${r.headline}**`, 'heading'));
 if (r.lines?.length) elements.push((literal?plain:markdown)(r.lines.slice(0, MAX_LINES).join('\n')));
 if (r.fields?.length) elements.push(...fieldRows(r.fields));
 if (r.timeline?.length) elements.push(...r.timeline.map(timelineRow));
 if (r.more?.lines.length) elements.push(folded(r.more,literal));
 if (formId && r.form) elements.push(formBlock(formId, r.form));
 if (buttons.length) elements.push(...buttonRows(buttons, r.buttonLayout));
 if (footer) elements.push(markdown(footer));
 if (r.note) elements.push(plain(r.note, 'notation', 'grey'));
 return {
  schema: '2.0',
  config: {update_multi: true, summary: {content: r.title}},
  header: {title: {tag: 'plain_text', content: r.title},
   ...(r.subtitle || r.tag ? {subtitle:{tag:'plain_text', content:[r.tag,r.subtitle].filter(Boolean).join(' · ')}} : {}), template: template || TONE_TEMPLATE[r.tone || 'info'] || TONE_TEMPLATE.info, padding: '12px 12px 12px 12px'},
  body: {elements},
 };
}

// ---- What a message shows ----

// Requests to the owner are written as text by the core (approvals.ts, desk.ts); the card shows the same text, with the
// closing "回复…" line as the grey note under the buttons (typing still works).
const REPLY_HINT = /^(回复|直接回复|reply\b|respond\b)/i;
const CHOICE_TITLE: Record<string, string> = {
 get opapproval(){return tr('Approve this operation?','操作待你批准');},
 get approval(){return tr('Approve this request?','请求待你批准');},
};
const CHOICE_NOUN: Record<string, string> = {get opapproval(){return tr('Operation','操作');}, get approval(){return tr('Request','请求');}};
const REMINDER = /^(提醒|reminder\b)/i;

function fromBody(body: string, title: string): RichMessage {
 const parts = String(body || '').trim().split(/\n{2,}/);
 const last = parts[parts.length - 1] || '';
 const hinted = parts.length > 1 && REPLY_HINT.test(last);
 const text = hinted ? parts.slice(0, -1) : parts;
 return {title, tone: 'decide', lines: text.join('\n\n').split('\n'), note: hinted ? last : undefined};
}

export function richOf(o: any): RichMessage | null {
 if (o.rich) {
  try { return JSON.parse(o.rich); } catch { return null; }
 }
 if (CHOICE_TITLE[o.kind]) {
  const title = REMINDER.test(String(o.body)) ? tr('Reminder: approval needed','提醒：请求还在等你批准') : CHOICE_TITLE[o.kind];
  return fromBody(o.body, title);
 }
 return null;
}

/** People only: the owner's own chats, or a private chat whose other side is a person. */
function forPeople(origin: any) {
 if (isOwnerDestination(origin)) return true;
 return !!origin?.isPrivate && origin.senderType === 'user';
}

/** Resolve the recipient again when rendering or replaying a saved card. */
export function cardLocale(origin: any) {
 return localeForOrigin(origin?.isPrivate && isOwnerDestination(origin) ? {...origin,isOwner:true} : origin);
}
export function cardFor(o: any, origin: any) {
 return withLocale(cardLocale(origin), () => renderFor(o,origin));
}
function renderFor(o:any,origin:any) {
 const r = richOf(o);
 if (!r) return null;
 if (!forPeople(origin) && !(r.groupCard === true && origin?.chatId && !origin.isPrivate &&
     o.kind === 'message' && !r.form && !r.buttons?.length && !choicesOf(o).length)) return null;
 if (o.superseded_by || o.card_closed) return closedCard(r,o.card_closed);
 const choices = isOwnerDestination(origin) ? choicesOf(o) : [];
 const formId = !choices.length && r.form ? o.id : undefined;
 const replies = (formId || choices.length ? [] : r.buttons || []).slice(0, MAX_REPLY_BUTTONS).map((b, i) => replyButton(b, i, o.id));
 const refs = r.image?.url ? [...r.links || [], {label:r.image.alt, url:r.image.url}] : r.links || [];
 const links = refs.map((l, i) => linkButton(l, !formId && !choices.length && !replies.length && i === 0));
 const card = renderCard(r, [...choices.map(c => choiceButton(c, o.id)), ...replies, ...links], undefined, undefined, formId, !!CHOICE_TITLE[o.kind]);
 if (Buffer.byteLength(JSON.stringify(card)) > MAX_CARD_BYTES) return null;
 return card;
}

/** The same card once its request is decided: the outcome as title and header colour, a closing line, no buttons and
 *  no reply hint. */
export function settledCard(o: any, state: ChoiceState) {
 const r = richOf(o);
 if (!r) return null;
 const own = choiceKind(o.kind)?.labels?.[state];
 const label = own || SETTLED_LABEL[state];
 const footer = `**${label}** · ${localTime(new Date(), 16).slice(5)}`;
 // An extension's kind keeps its own title with the outcome after it; approvals become 操作已批准 etc.
 const noun=CHOICE_NOUN[o.kind];
 const title = getLocale()==='en'
  ? (own ? r.title+' ('+label+')' : noun ? noun+' '+label.toLowerCase() : label)
  : own ? `${r.title}（${label}）` : (noun || '') + label;
 return renderCard({...r, title, note: undefined}, [], footer, SETTLED_TEMPLATE[state], undefined, !!CHOICE_TITLE[o.kind]);
}

export function submittedCard(r: RichMessage, label: string) {
 return renderCard({...r, note: undefined}, [], `**${label}** · ${localTime(new Date(), 16).slice(5)}`, 'green');
}

/** A stale client receives a compact, localized card without the previous actions. */
export function closureLabel(state?:CardCloseState) {
 switch (state) {
  case 'expired': return tr('This card has expired.','此卡片已过期。');
  case 'cancelled': return tr('This card was cancelled.','此卡片已取消。');
  case 'resolved': return tr('This card has been resolved.','此卡片已处理。');
  default: return tr('Replaced by a newer card.','已由新卡片替代。');
 }
}
export function closedCard(r: RichMessage,state?:CardCloseState) {
 return renderCard({title: r.title}, [], closureLabel(state), 'grey');
}
