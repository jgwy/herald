// Connection providers perform their own handshake. The host owns the target,
// the one-time correlation state and the transition to a live connection.
import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {db, credential, getSetting, setSetting, saveCredential, getSpace, hash, event} from '../store.ts';
import {isSupervisor} from '../access/who.ts';
import {refreshActor} from '../auth/actor.ts';
import {requireFullOwner, requireRole, requireSpaceAccess, type Actor} from '../auth/guard.ts';
import {channelOf, type Channel} from '../channel.ts';
import {registerChat} from './chats.ts';
import {restartConnectors} from './connectors.ts';

const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), {statusCode});
const key = (space: string, kind: string) => 'channelSetup:' + JSON.stringify([space,kind]);
const revision = (space: string, kind: string) => hash(String(db.prepare(
 'SELECT value FROM credentials WHERE space_id=? AND kind=?').get(space,kind)?.value ?? ''));

export function invalidateSetup(space: string, kind: string) {
 db.prepare('DELETE FROM settings WHERE key=?').run(key(space,kind));
}

const platformSchema = z.object({
 appId: z.string().trim().min(1).max(100).optional(),
 appSecret: z.string().max(1000).optional(),
 ownerId: z.string().trim().max(200).optional(),
 privateChatId: z.string().trim().max(200).optional(),
 listenChats: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
 supervisor: z.boolean().optional(),
 enabled: z.boolean().optional(),
});
/** Merges the update into the saved value: undefined and empty-string secrets keep what was there. */
export function merge(old: any, update: any, secrets: string[]) {
 const out = {...old};
 for (const [k, v] of Object.entries(update)) {
  if (v === undefined || (secrets.includes(k) && v === '')) continue;
  out[k] = v;
 }
 return out;
}

// Both manual configuration and setup callbacks pass through the same validation.
export async function configureChannel(actor: Actor, space: string, ch: Channel, input: unknown) {
 const kind = ch.id;
 const old = credential(space,kind) || {};
 const previous = !!old.appId && isSupervisor(space,kind,old.appId);
 let body, supervisor = false;
 if (ch.config.save === 'bot') {
  const {supervisor: requested, ...update} = platformSchema.strict().parse(input);
  const replaced = old.appId && update.appId && old.appId !== update.appId;
  if (replaced && !update.appSecret) throw fail('更换应用时请同时填写新的 App Secret');
  body = merge({ownerId:'', privateChatId:'', listenChats:[], enabled:false, ...(replaced ? {} : old)}, update, ['appSecret']);
  delete body.supervisor;
  if (!body.appId || !body.appSecret) throw fail('请填写 App ID 和 App Secret');
  supervisor = requested ?? (!replaced && previous);
  if (supervisor && !body.privateChatId) throw fail('设为全局入口时，需要本人私聊会话 ID');
 } else body = ch.config.save(old,input);

 if (previous || supervisor || old.ownerId || old.privateChatId || body.ownerId || body.privateChatId) {
  requireFullOwner({actor});
 }
 db.exec('SAVEPOINT configure_channel');
 try {
  if (old.appId && old.appId !== body.appId) {
   for (const linked of ch.config.linked || []) db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space,linked);
  }
  saveCredential(space,kind,body);
  if (supervisor) setSetting('supervisor',{spaceId:space,kind,appId:body.appId});
  else if (previous) setSetting('supervisor',null);
  invalidateSetup(space,kind);
  db.exec('RELEASE configure_channel');
 } catch (err) {
  db.exec('ROLLBACK TO configure_channel; RELEASE configure_channel');
  throw err;
 }
 event('config', ch.label + '连接设置已保存',space);
 const connected = await restartConnectors(space,kind);
 return {configured:true,connected};
}

export type ChannelSetupTarget = Readonly<{spaceId: string; channel: string; provider: string}>;
function target(actor: Actor, t: ChannelSetupTarget) {
 const current = requireRole({actor: refreshActor(actor)},['owner','admin']);
 requireSpaceAccess({actor:current}, t.spaceId, 'write');
 const ch = channelOf(t.channel);
 if (!ch || !getSpace(t.spaceId)?.connectors.includes(ch.id)) throw fail('工作空间没有此渠道',404);
 if (typeof t.provider !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(t.provider)) throw fail('无效的接入方式');
 const old = credential(t.spaceId,ch.id);
 if (old?.ownerId || old?.privateChatId || (old?.appId && isSupervisor(t.spaceId,ch.id,old.appId))) requireFullOwner({actor: current});
 return {ch,current};
}
function verify(actor: Actor, t: ChannelSetupTarget, state: string) {
 const {ch,current} = target(actor,t);
 const pending = getSetting(key(t.spaceId,ch.id));
 if (!pending || pending.user !== actor.userId || pending.provider !== t.provider ||
     typeof state !== 'string' || state.length !== 43 || pending.digest !== hash(state)) throw fail('接入请求无效或已处理',409);
 if (pending.expires <= Date.now() || pending.revision !== revision(t.spaceId,ch.id)) {
  invalidateSetup(t.spaceId,ch.id);
  throw fail('接入请求已过期或连接已更改，请重新开始',409);
 }
 return {ch,current};
}

/** Use from authenticated extension routes. Only finish after verifying the
 * external identity and provisioning result in the provider's own protocol. */
export const channelSetup = Object.freeze({
 async refreshGroup(actor: Actor, spaceId: string, channel: string, chatId: string) {
  const t = {spaceId,channel,provider:'group'};
  const {ch} = target(actor,t);
  if (!ch.resolveChat) throw fail('渠道不支持群成员查询', 400);
  const config = credential(spaceId,channel);
  if (!config?.enabled || !config.appId) throw fail('请先启用渠道',409);
  if (typeof chatId !== 'string' || !chatId.trim() || chatId.length > 256) throw fail('无效的群标识');
  const before = revision(spaceId,channel);
  const result = await ch.resolveChat(config,spaceId,chatId);
  target(actor,t);
  if (revision(spaceId,channel) !== before) throw fail('连接已变更',409);
  if (!result || typeof result.member !== 'boolean') return null;
  const old = db.prepare('SELECT space_id,kind FROM chats WHERE app_id=? AND chat_id=?').get(config.appId,chatId);
  if (old && (old.space_id !== spaceId || old.kind === 'p2p')) throw fail('会话与工作空间不匹配',409);
  const name = typeof result.name === 'string' ? result.name.slice(0,200) : undefined;
  registerChat(config.appId,spaceId,chatId,{kind:'group',member:result.member,name});
  return {member:result.member,name};
 },
 begin(actor: Actor, t: ChannelSetupTarget) {
  const {ch} = target(actor,t);
  const state = randomBytes(32).toString('base64url');
  const expires = Date.now() + 10 * 60_000;
  setSetting(key(t.spaceId,ch.id), {digest:hash(state),expires,provider:t.provider,user:actor.userId,
   revision:revision(t.spaceId,ch.id)});
  return {state,expires};
 },
 cancel(actor: Actor, t: ChannelSetupTarget, state: string) {
  const {ch} = verify(actor,t,state);
  invalidateSetup(t.spaceId,ch.id);
 },
 async finish(actor: Actor, t: ChannelSetupTarget, state: string, verifiedConfig: unknown) {
  const {ch,current} = verify(actor,t,state);
  return configureChannel(current,t.spaceId,ch,verifiedConfig);
 },
});
