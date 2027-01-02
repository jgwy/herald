// QQ: official QQ bots (WebSocket gateway). No reactions (greetings get a canned reply), passive replies only within a
// window after the user's message (msgTime), "typing" in private chats. Binding the owner: routes.ts.
//
// Entry point: the default export (the channel definition); the protocol itself is in qq.ts.
import {t as tr, localeForOrigin, withLocale} from '../../core/sdk.ts';
import {readFileIn, defineChannel} from '../../core/sdk.ts';
import {preloadQQ} from './attachments.ts';
import {notes} from './notes.mjs';
import {qqConnect, deliver as qqDeliver, quickReply, qqTyping} from './qq.ts';
import {qqRoutes} from './routes.ts';

/** Attachments are read (through the task's checked roots) up to this size. */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Reads the attachments, then sends; the ones that could not be read are listed under the text. */
async function sendQQ(c: any, origin: any, body: string, files: {path: string, name: string}[], roots: string[], receipt: string) {
 const ready: {path: string, name: string, data: Buffer}[] = [], failed: string[] = [];
 for (const f of files) {
  try { ready.push({...f, data: readFileIn(roots, f.path, MAX_ATTACHMENT_BYTES)}); }
  catch (e: any) { failed.push(tr('{file} ({error})','{file}（{error}）',{file:f.name,error:String(e?.message||e).slice(0,120)})); }
 }
 return qqDeliver(c, origin, failed.length ? body+'\n\n'+tr('Could not upload attachments: ','附件未能上传：')+failed.join(tr(', ','、')) : body, ready, receipt);
}

export default defineChannel({
 id: 'qq',
 get label(){return tr('QQ bot','QQ 机器人');},
 appName: 'QQ',
 get description(){return tr('Official QQ bot for groups and direct messages.','QQ 官方机器人：群和私聊。');},
 scenes: {primary: true},
 start: (space, c, ctx) => qqConnect(space, c, ctx.status, ctx.receive),
 deliver: (c, origin, o, files, roots) => withLocale(localeForOrigin(origin),()=>sendQQ(c, origin, o.body, files, roots, o.id)),
 greet: quickReply,
 config: {secrets: ['appSecret'], save: 'bot'},
 card: (c, message) => ({
  configured: !!c,
  problem: c && !c.ownerId ? tr('Generate a code and send it to the bot in a direct message to link your QQ account.','未绑定本人 QQ：生成绑定码后私聊机器人') : message && /失败|未能|failed|could not/i.test(message) ? message : '',
  idle: tr('Enabled','已启用'),
 }),
 typing: qqTyping,
 notes,
 preload: (t, origin, home) => preloadQQ(origin, home, t),
 routes: qqRoutes,
});
