// Keep the exact receipt returned by Feishu. Undoing it needs only write permission and still works after a restart.
import {t as tr} from '../../core/sdk.ts';
import {db, collabSettings, event} from '../../core/sdk.ts';
import {TAP_PREFIX} from './cards.ts';

db.exec(`CREATE TABLE IF NOT EXISTS feishu_reactions(
 app_id TEXT, message_id TEXT, emoji TEXT, reaction_id TEXT NOT NULL, created INTEGER,
 PRIMARY KEY(app_id,message_id,emoji));
 CREATE INDEX IF NOT EXISTS feishu_reactions_age ON feishu_reactions(created)`);
const pending = new Map<string, Promise<boolean>>();
const rejectedEmoji = new Set<string>();
const ack = () => collabSettings().ackEmoji || 'GLANCE';

export function reactions(client: (config: any) => any) {
 async function add(c: any, messageId: string, emoji: string, use: string): Promise<boolean> {
  let id: string | undefined;
  try {
   const r = await client(c).im.messageReaction.create({path: {message_id: messageId}, data: {reaction_type: {emoji_type: use}}});
   if (r?.code !== 0) throw new Error();
   id = r.data?.reaction_id;
  } catch {
   if (use !== 'OnIt' && await add(c, messageId, emoji, 'OnIt')) {
    rejectedEmoji.add(emoji);
    event('collab', tr('Feishu rejected {emoji}. Using OnIt instead. Change the reaction code in group settings.','飞书不接受表情 {emoji}，已改用 OnIt；可在群协作设置里换成其他表情代码',{emoji}));
    return true;
   }
   if (use === 'OnIt') event('collab', tr('Reaction failed. Check the im:message.reactions:write_only permission.','添加表情失败，机器人可能缺少 im:message.reactions:write_only 权限'));
   return false;
  }
  if (id) {
   db.prepare('DELETE FROM feishu_reactions WHERE created<?').run(Date.now() - 30 * 86400e3);
   db.prepare('INSERT OR REPLACE INTO feishu_reactions VALUES(?,?,?,?,?)').run(c.appId, messageId, emoji, id, Date.now());
  }
  return true;
 }
 return {
  async react(c: any, messageId: string, emoji = ack()) {
   if (messageId.startsWith(TAP_PREFIX)) return false;
   const key = JSON.stringify([c.appId, messageId, emoji]);
   const active = pending.get(key);
   if (active) return active;
   const promise = add(c, messageId, emoji, rejectedEmoji.has(emoji) ? 'OnIt' : emoji);
   pending.set(key, promise);
   try { return await promise; } catch { return false; } finally { pending.delete(key); }
  },
  async unreact(c: any, messageId: string, emoji = ack()) {
   try {
    await pending.get(JSON.stringify([c.appId, messageId, emoji]));
    const row = db.prepare('SELECT reaction_id FROM feishu_reactions WHERE app_id=? AND message_id=? AND emoji=?').get(c.appId, messageId, emoji);
    if (!row) return false;
    const r = await client(c).im.messageReaction.delete({path: {message_id: messageId, reaction_id: row.reaction_id}});
    if (r?.code !== 0) return false;
    db.prepare('DELETE FROM feishu_reactions WHERE app_id=? AND message_id=? AND reaction_id=?').run(c.appId, messageId, row.reaction_id);
    return true;
   } catch { return false; }
  },
 };
}
