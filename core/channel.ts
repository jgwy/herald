// Channels: where messages come from and go to (Feishu, QQ, WeChat, …). Each one is a folder channels/<id>/ whose
// channel.ts default-exports a Channel. The core names none of them: it starts every configured connection, runs every
// inbound message through one pipeline (core/conversation/inbound.ts) and delivers the outbox through the channel the
// message came from. What differs between platforms is declared here as capabilities.
import {mountIsolated} from './isolate.ts';
import {requireCompatible} from './version.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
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
};
export type ChannelContext = {
 /** Hand a received message to the core's pipeline. */
 receive: (m: Inbound, x: Received) => Promise<void>,
 /** Connection status shown on the scene's card and in events. */
 status: (text: string) => void,
};

/** A message's structured form, beside its plain text (outbox.rich). A channel that can render it (Feishu cards) shows
 *  this to people; everyone else, and every agent, gets the plain text. tone: info, decide (waits on the reader), done,
 *  fail, warn. fields: key facts as label and value; more: a list folded away by default; links: opened as buttons. */
export type RichMessage = {
 title: string,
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
  *  core/conversation/choices.ts) may be rendered; outbox.body is always the complete plain text. */
 deliver(config: any, origin: any, outbox: any, files: {path: string, name: string}[], roots: string[]): Promise<string | null>;
 /** Sending the same outbox row again never posts it twice (Feishu: the uuid of each piece), so a send that got no answer
  *  (timeout, 5xx, rate limit) is retried a few times instead of being left for the owner to check. */
 idempotentDelivery?: boolean;
 /** Redraw a card this bot sent from the outbox row as it is now (its rich form changed); absent: cannot. */
 redraw?(config: any, messageId: string, o: any): Promise<void>;
 /** Take back a message this bot sent (absent: the platform cannot, or not yet here). */
 unsend?(config: any, messageId: string): Promise<void>;
 /** A reaction as the pick-up signal (absent: the platform has none). */
 react?(config: any, messageId: string, emoji?: string): Promise<boolean>;
 /** Without reactions: a canned answer to a greeting (no model run), or null to stay silent. */
 greet?(text: string, isOwner: boolean): string | null;
 /** Only these senders may start work (others are recorded, not answered). */
 admit?(config: any, senderId: string): boolean;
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

const ROOT = resolve('channels');
const channels = new Map<string, LoadedChannel>();
export const allChannels = () => [...channels.values()];
export const channelOf = (id: string | null | undefined) => (id && channels.get(id)) || null;
/** Channels whose bots use the shared bot form (App ID/Secret, owner, private chat, supervisor). */
export const botChannels = () => allChannels().filter(c => c.config.save === 'bot').map(c => c.id);
/** Channel ids, for credential lookups (kinds). */
export const channelIds = () => [...channels.keys()];

/** Loads channels/<id>/channel.ts (with channel.json). */
export async function loadChannels() {
 const dirs = existsSync(ROOT) ? readdirSync(ROOT, {withFileTypes: true}).filter(d => d.isDirectory() && existsSync(join(ROOT, d.name, 'channel.ts'))).map(d => join(ROOT, d.name)) : [];
 for (const dir of dirs) {
  try {
   const manifest = JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8'));
   const id = dir.split('/').pop()!;
   if (manifest.name !== id || !/^\d+\.\d+\.\d+/.test(String(manifest.version))) throw new Error('channel.json 要有 name（= 文件夹名）和 version（x.y.z）');
   const warn = requireCompatible(manifest);
   if (warn) console.warn(`[channel ${id}] ${warn}`);
   const c: Channel = (await import(pathToFileURL(join(dir, 'channel.ts')).href)).default;
   if (c?.id !== id) throw new Error(`id 必须与文件夹名一致（${c?.id}）`);
   channels.set(id, {...c, dir});
  } catch (e: any) { console.error('[channel]', dir, String(e?.message || e).slice(0, 300)); }
 }
 console.log('[channels]', [...channels.keys()].join(', '));
}
/** A tool some channel provides, by name. */
export function channelTool(name: string) { for (const c of channels.values()) if (c.tools?.[name]) return c.tools[name]; return null; }
export function mountChannelRoutes(app: FastifyInstance) { for (const c of allChannels()) if (c.routes) mountIsolated(app, `channel ${c.id}`, s => c.routes!(s)); }
export const defineChannel = (c: Channel) => c;
/** Registers a channel that has no folder (tests use a stand-in this way). */
export const addChannel = (c: Channel) => { channels.set(c.id, {...c, dir: ''}); };
