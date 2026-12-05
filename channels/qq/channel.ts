// QQ: official QQ bots (WebSocket gateway). No reactions (greetings get a canned reply), passive replies only within a
// window after the user's message (msgTime), "typing" in private chats. Binding the owner: routes.ts.
//
// Entry point: the default export (the channel definition); the protocol itself is in qq.ts.
import {readFileIn, defineChannel} from '../../core/sdk.ts';
import {preloadQQ} from './attachments.ts';
import {notes} from './notes.mjs';
import {qqConnect, deliver as qqDeliver, quickReply, qqTyping} from './qq.ts';
import {qqRoutes} from './routes.ts';

/** Attachments are read (through the task's checked roots) up to this size. */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Reads the attachments, then sends; the ones that could not be read are listed under the text. */
async function sendQQ(c: any, origin: any, body: string, files: {path: string, name: string}[], roots: string[]) {
 const ready: {path: string, name: string, data: Buffer}[] = [], failed: string[] = [];
 for (const f of files) {
  try { ready.push({...f, data: readFileIn(roots, f.path, MAX_ATTACHMENT_BYTES)}); }
  catch (e: any) { failed.push(`${f.name}（${String(e?.message || e).slice(0, 120)}）`); }
 }
 return qqDeliver(c, origin, failed.length ? `${body}\n\n附件未能上传：${failed.join('、')}` : body, ready);
}

export default defineChannel({
 id: 'qq',
 label: 'QQ 机器人',
 appName: 'QQ',
 description: 'QQ 官方机器人：群和私聊。',
 scenes: {primary: true},
 start: (space, c, ctx) => qqConnect(space, c, ctx.status, ctx.receive),
 deliver: (c, origin, o, files, roots) => sendQQ(c, origin, o.body, files, roots),
 greet: quickReply,
 config: {secrets: ['appSecret'], save: 'bot'},
 card: (c, message) => ({
  configured: !!c,
  problem: c && !c.ownerId ? '未绑定本人 QQ：生成绑定码后私聊机器人' : message && /失败|未能/.test(message) ? message : '',
  idle: '已启用',
 }),
 typing: qqTyping,
 notes,
 preload: (t, origin, home) => preloadQQ(origin, home),
 routes: qqRoutes,
});
