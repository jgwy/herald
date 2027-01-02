// Channels: where messages come from and go to (Feishu, QQ, WeChat, …). Each one is a folder channels/<id>/ whose
// channel.ts default-exports a Channel. The core names none of them: it starts every configured connection, runs every
// inbound message through one pipeline (core/conversation/inbound.ts) and delivers the outbox through the channel the
// message came from. What differs between platforms is declared here as capabilities.
import {mountIsolated} from './isolate.ts';
import {requireCompatible} from './version.ts';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {bundledDirs, channelDirs, validChannelId} from './extension-paths.ts';
import {pathToFileURL} from 'node:url';
import type {FastifyInstance} from 'fastify';
import type {Inbound} from './conversation/collab.ts';

/** What a channel tells the core about one received message, besides the message itself. */
export type Received = {
 /** The bot's own id on this platform (to tell its own messages and @-mentions apart). */
 self: string,
 /** Platform fields kept on the task's origin (e.g. attachments, msgTime). */
 origin?: Record<string, any>,
 /** The message carries files (a greeting with a file is not small talk). */
 hasFiles?: boolean,
 /** Called once the message is recorded (fresh: first time seen). */
 recorded?: (row: any, fresh: boolean) => void,
 /** A persisted, single-use reply. Wait for dispatch and resume an interrupted delivery with this outbox id. */
 durableReply?: string,
};
type Connection = {platform: string; configSpace: string; appId: string};
type ChannelSender = {senderId: string; tenantId?: string; unionId?: string};
/** A bot-visible event. The sender is a platform identity, with no implied local role or grant. */
export type ChannelEvent = Readonly<Connection & ChannelSender & {
 type: string; eventId: string; data: Readonly<Record<string, unknown>>;
 /** Fetch just this event's text and quoted passage, where supported, using the bot's access. */
 read?: () => Promise<{text: string; quote?: string}>;
}>;
type Option = {label: string; value: string};
export type CardField = {name: string; label: string; required?: boolean} & (
 | {type?: 'text'; initial?: string; multiline?: boolean; placeholder?: string}
 | {type: 'select'; options: Option[]; initial?: string; placeholder?: string}
 | {type: 'multiSelect'; options: Option[]; initial?: string[]; placeholder?: string}
 | {type: 'checkbox'; initial?: boolean}
);
export type CardForm = {extension: string; action: string; submit?: string; fields: CardField[]};
export type CardFeature = 'subtitle' | 'image' | 'timeline' | 'buttons' | 'buttonLayout' | 'supersede' | 'close' | NonNullable<CardField['type']>;
export type TimelineItem = {
 label: string; time?: string; detail?: string; badge?: string; items?: string[];
 state?: 'done' | 'active' | 'pending' | 'failed';
};
type CardValues = {
 /** Text and single-select fields. A missing optional field is an empty string. */
 values: Readonly<Record<string, string>>;
 selections?: Readonly<Record<string, readonly string[]>>;
 checks?: Readonly<Record<string, boolean>>;
};
/** One submission per card. Deduplicate external side effects by outboxId across process restarts. */
export type CardSubmission = Readonly<Connection & ChannelSender & CardValues & {
 outboxId: string; messageId: string; chatId: string; action: string;
}>;
export {parseCardValues} from './conversation/card-fields.ts';
export type ChannelHooks = {
 onEvent?: (event: ChannelEvent) => void | Promise<void>;
 /** Called only for the form naming this extension. Throw for a failed submission. Each connector defines retry limits. */
 onSubmit?: (form: CardSubmission) => void | Promise<void>;
};
export type ChannelContext = {
 /** Hand a received message to the core's pipeline. */
 receive: (m: Inbound, x: Received) => Promise<void>,
 /** Connection status shown on the scene's card and in events. */
 status: (text: string) => void,
 dispatchChannelEvent: (ev: Omit<ChannelEvent, keyof Connection>) => Promise<void>,
 submitCardForm: (extension: string, submission: Omit<CardSubmission, keyof Connection>) => Promise<void>,
};

/** A message's structured form, beside its plain text (outbox.rich). A channel that can render it (Feishu cards) shows
 *  this to people; everyone else, and every agent, gets the plain text. tone: info, decide (waits on the reader), done,
 *  fail, warn. fields: key facts as label and value; more: a list folded away by default; links: opened as buttons. */
export type RichMessage = {
 title: string,
 subtitle?: string,
 tag?: string,
 /** Explicitly allow a display-only card in a group. Interactive callbacks stay private. */
 groupCard?: boolean,
 /** Native resources render inline. HTTPS references are links and never fetched by the host. */
 image?: {alt: string; caption?: string} & ({key:string; url?:never} | {url:string; key?:never}),
 buttonLayout?: 'row' | 'column',
 tone?: 'info' | 'decide' | 'done' | 'fail' | 'warn',
 lines?: string[],
 fields?: {label: string, value: string}[],
 more?: {title: string, lines: string[]},
 links?: {label: string, url: string}[],
 note?: string,
 /** One line in large type under the header: the answer, the number, the decision. */
 headline?: string,
 /** Reply buttons: a tap sends `reply` as the reader's own message (as if typed), so the conversation goes on. */
 buttons?: {label: string, reply: string}[],
 timeline?: TimelineItem[],
 /** A form is delivered only to its named extension, separately from replies and approvals. */
 form?: CardForm,
 /** Replace earlier private reply buttons or forms for this topic after confirmed card delivery. */
 supersedeKey?: string,
};

/** What deliver throws when the platform answered and refused the message (bad receiver, no permission, content
 *  rejected): retrying cannot help, so the row is marked failed at once. Any other error means no definite answer. */
export const refused = (message: string) => Object.assign(new Error(message), {refused: true});

export interface Channel {
 /** = folder name; origin.platform, the credential kind and the connection card id. */
 id: string;
 label: string;
 /** How prompts name it: 「<appName>私聊」「<appName>群」. */
 appName: string;
 description?: string;
 /** Which scenes have it: a scene whose platform is this channel (primary), or also scenes of these platforms (e.g.
  *  WeChat as an extra entry of a Feishu company). */
 scenes: {primary?: boolean, alsoOn?: string[]};
 /** Connect one scene's bot; returns how to stop it. */
 start(space: string, config: any, ctx: ChannelContext): {stop?: () => void} | void | Promise<{stop?: () => void} | void>;
 /** Send one outbox message; files are read by the channel from the sending task's folders (roots). Returns the
  *  platform's message id. outbox.rich (JSON RichMessage) and the replies it offers (choicesOf in
  *  core/conversation/choices.ts) may be rendered; outbox.body is always the complete plain text.
  *  Channels supporting supersede or close call confirmCard only after sending the interactive card itself.
  *  Reject callbacks and render read-only when outbox.superseded_by or outbox.card_closed is set. */
 deliver(config: any, origin: any, outbox: any, files: {path: string, name: string}[], roots: string[], confirmCard?: () => void): Promise<string | null>;
 /** Sending the same outbox row again never posts it twice (Feishu: the uuid of each piece), so a send that got no answer
  *  (timeout, 5xx, rate limit) is retried a few times instead of being left for the owner to check. */
 idempotentDelivery?: boolean;
 /** Supported rich components. The plain body remains authoritative on fallback. */
 cards?: readonly CardFeature[];
 /** Redraw a card this bot sent from the outbox row as it is now (its rich form changed); absent: cannot. */
 redraw?(config: any, messageId: string, o: any): Promise<void>;
 /** Take back a message this bot sent (absent: the platform cannot, or not yet here). */
 unsend?(config: any, messageId: string): Promise<void>;
 /** A reaction as the pick-up signal (absent: the platform has none). */
 react?(config: any, messageId: string, emoji?: string): Promise<boolean | string>;
 /** Confirm the bot's membership in one group. A null answer is inconclusive. */
 resolveChat?(config:any, space:string, chatId:string):Promise<{member:boolean;name?:string}|null>;
 /** Remove this bot's own reaction, defaulting to its pick-up signal. */
 unreact?(config: any, messageId: string, emoji?: string): Promise<boolean>;
 /** Without reactions: a canned answer to a greeting (no model run), or null to stay silent. */
 greet?(text: string, isOwner: boolean): string | null;
 /** Only these senders may start work (others are recorded, not answered). */
 admit?(config: any, senderId: string, message: Readonly<Inbound>): boolean;
 /** A "typing…" signal while Herald works. */
 typing?(config: any, origin: any): void;
 /** Group replies attach to the asking message or its topic (otherwise a reply is a plain message to the chat). */
 threads?: boolean;
 /** Can message the owner directly by his id (a company's bot DMs him its notices). */
 ownerDM?: boolean;
 /** The owner's global-entry groups exist on this platform (supervisor bot). */
 globalGroups?: boolean;
 /** Periodic catch-up (reads a platform that does not push everything). */
 poll?(ctx: {receive: (space: string, config: any, m: Inbound, x: Received) => Promise<void>}): Promise<void>;
 /** Notes for the message prompt (platform rules), after the source line. */
 notes?(origin: any, ctx: {lender: string, fullMessages: boolean}): string[];
 /** The connection card: whether this scene's bot is set up, what needs the owner's action given the last status
  *  message, and the text when all is well. */
 card(config: any | null, message?: string): {configured: boolean, unconfigured?: string, problem?: string, idle?: string};
 /** Agent tools this platform brings (e.g. Feishu's lark-cli): run; risk ('read' means not a write); daily: ordinary
  *  daily work that members working under the owner's grant may do. Descriptions live in prompts/tools.mjs. */
 tools?: Record<string, {run: (w: any, body: any) => Promise<any>, risk?: (w: any, body: any) => Promise<string>, daily?: boolean}>;
 /** The connection's configuration: secrets (stored, never returned), credential kinds that belong to it and go
  *  when it is removed, and how an update is saved: 'bot' (App ID/Secret, owner, private chat, listened chats,
  *  supervisor — the shared bot form) or a function (old, body) → new config (throwing a 4xx error to refuse). */
 config: {secrets: string[], linked?: string[], save: 'bot' | ((old: any, body: any) => any)};
 /** Extra fields for the dashboard's view of one scene's connection (e.g. Feishu's receive scopes). */
 configView?(space: string, config: any, refresh: boolean): Promise<Record<string, any>>;
 /** Download the request's files into the task's /session/downloads before it starts; returns the images. */
 preload?(task: any, origin: any, home: string): Promise<string[]>;
 /** Dashboard routes (logins, bindings). */
 routes?(app: FastifyInstance): void;
}
export type LoadedChannel = Channel & {dir: string};


const channels = new Map<string, LoadedChannel>();
export const allChannels = () => [...channels.values()];
export const channelOf = (id: string | null | undefined) => (id && channels.get(id)) || null;
/** A channel capability describes its renderer. Group policy or size limits may still require plain text. */
export function supportsCard(platform: string, ...features: CardFeature[]): boolean {
 const cards = channelOf(platform)?.cards;
 return !!cards?.length && features.every(feature => cards.includes(feature));
}
/** Channels whose bots use the shared bot form (App ID/Secret, owner, private chat, supervisor). */
export const botChannels = () => allChannels().filter(c => c.config?.save === 'bot').map(c => c.id);
/** Channel ids, for credential lookups (kinds). */
export const channelIds = () => [...channels.keys()];

/** Loads channels/<id>/channel.ts (with channel.json). */
export async function loadChannels() {
 for (const dir of channelDirs(bundledDirs('channel'))) {
  try {
   const manifest = JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8'));
   const id = dir.split('/').pop()!;
   if (channels.has(id)) throw new Error('渠道标识已注册');
   if (!validChannelId(id)) throw new Error('渠道标识无效或保留');
   if (manifest.name !== id || !/^\d+\.\d+\.\d+/.test(String(manifest.version))) throw new Error('channel.json 要有 name（= 文件夹名）和 version（x.y.z）');
   const warn = requireCompatible(manifest);
   if (warn) console.warn(`[channel ${id}] ${warn}`);
   const c: Channel = (await import(pathToFileURL(join(dir, 'channel.ts')).href)).default;
   if (c?.id !== id) throw new Error(`id 必须与文件夹名一致（${c?.id}）`);
   channels.set(id, Object.assign(Object.create(Object.getPrototypeOf(c),Object.getOwnPropertyDescriptors(c)),{dir}));
  } catch (e: any) { console.error('[channel]', dir, String(e?.message || e).slice(0, 300)); }
 }
 console.log('[channels]', [...channels.keys()].join(', '));
}
/** A tool some channel provides, by name. */
export function channelTool(name: string) { for (const c of channels.values()) if (c.tools?.[name]) return c.tools[name]; return null; }
export function mountChannelRoutes(app: FastifyInstance) { for (const c of allChannels()) if (c.routes) mountIsolated(app, `channel ${c.id}`, s => c.routes!(s)); }
export const defineChannel = (c: Channel) => c;
/** Registers a channel that has no folder (tests use a stand-in this way). */
export const addChannel = (c: Channel) => { channels.set(c.id, Object.assign(Object.create(Object.getPrototypeOf(c),Object.getOwnPropertyDescriptors(c)),{dir:''})); };
