import {wakeOutbox} from '../db/outbox-wake.ts';
import {groupQuietUntil} from './quiet-hours.ts';
import {localeForOrigin,localeForSpace,withLocale,t as tr,translate} from '../i18n/server.ts';
import {randomUUID} from 'node:crypto';
import {db, credential, getSetting, setSetting, event, now, collabSettings} from '../store.ts';
import {ownerDestination, spaceOwnerDestination, enqueue} from './collab.ts';
import {ownerConfig} from './owner-destination.ts';
import {cardDestination, outboundCardProblems, prepareOutbound} from './outbound.ts';
import {allChannels, channelIds, channelOf, channelTool, type RichMessage} from '../channel.ts';
import {receive} from './inbound.ts';
import {currentChannelRecipient} from '../team/policy.ts';
import {channelHooks} from './channel-hooks.ts';
import {taskRoots} from '../container/files.ts';
import {gitlabTool} from '../tools/gitlab.ts';
import {gitRemoteTool} from '../tools/gitremote.ts';
import {githubTool} from '../tools/github.ts';
import {opsTool} from '../broker/ops.ts';
import {OWNER} from '../profile.mjs';
import {taskOrigin} from '../access/authority.ts';
import {disclosable, globalGroupAllowed, isSupervisor, ownerReleased, ownerSeat} from '../access/index.ts';
const connections=new Map<string,{stop?: () => void}>();
// inbound replies look up Herald's sent messages by platform id. (outbox_status index lives in core/db/schema.ts.)
db.exec('CREATE INDEX IF NOT EXISTS outbox_platform_message ON outbox(platform_message_id)');
// down: the connection could not start (start() threw); the card shows it as needing action until a start succeeds.
function status(space:string,kind:string,message:string,down=false){const c=getSetting('connections',{});c[space+':'+kind]={message,updated:now(),...(down?{down:true}:{})};setSetting('connections',c);event(down?'error':'connection',message,space);}
// Connections: every configured bot of every channel (channels/<id>/channel.ts) is started here; messages go to the
// shared pipeline (inbound.ts).
// A channel whose start() throws is marked down (logged, an error event, the card needs action); the others and the
// service keep going. Returns whether it started.
export async function restartConnectors(space: string, kind: string) {
 const key = space + ':' + kind, old = connections.get(key);
 connections.delete(key);
 try { old?.stop?.(); } catch {}
 const ch = channelOf(kind), config = credential(space,kind);
 if (!ch || !config?.enabled) return false;
 // A slower start may finish after a reconfiguration. Only the newest
 // connection can publish events or own the stop handle.
 const slot: {stop?: () => void} = {};
 connections.set(key,slot);
 const current = () => connections.get(key) === slot;
 const hooks = channelHooks(kind,space,config.appId);
 try {
  const handle = await withLocale(localeForSpace(space),()=>ch.start(space,config,{
   dispatchChannelEvent: async ev => { if (current()) await hooks.dispatchChannelEvent(ev); },
   submitCardForm: async (ext,form) => {
    if (!current()) throw new Error(tr('The connection has changed.','连接已更新'));
    return hooks.submitCardForm(ext,form);
   },
   receive: async (m,x) => {
    if (!current()) return;
    const live = credential(space,kind);
    if (live?.enabled && live.appId === config.appId) await receive(ch,space,live,m,x);
   },
   status: text => { if (current()) status(space,kind,text); },
  }));
  if (!current()) { handle?.stop?.(); return false; }
  if (handle?.stop) slot.stop = () => handle.stop?.();
 } catch {
  if (current()) {
   connections.delete(key);
   status(space,kind,translate(localeForSpace(space),'Could not start the connection. Check the channel settings.','连接启动失败，请检查渠道配置'),true);
  }
  return false;
 }
 const live = getSetting('connections',{}) || {};
 if (live[key]?.down) { delete live[key]; setSetting('connections',live); }
 return true;
}
/** One catch-up pass of every channel that polls. */
export const pollNow=async()=>{for(const ch of allChannels())if(ch.poll){try{await ch.poll({receive:(space,c,m,x)=>receive(ch,space,c,m,x)});}catch(e:any){event('error',tr('Could not check {channel} group messages: ','{channel} 群消息巡检失败：',{channel:ch.label})+String(e?.message).slice(0,200));}}};
export async function startConnectors(){const kinds=channelIds();if(!kinds.length)return;for(const c of db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(()=>'?').join(',')||"''"})`).all(...kinds) as any[])await restartConnectors(c.space_id,c.kind);
 const tick=()=>{void pollNow().catch(e=>event('error',tr('Could not check group messages: ','群消息巡检失败：')+String(e?.message).slice(0,200))).finally(()=>{setTimeout(tick,collabSettings().pollSeconds*1000).unref();});};setTimeout(tick,15000).unref();}
// A send with no definite answer (timeout, 5xx, rate limit) is retried after these delays, within RETRY_WINDOW_MS of
// its first try, on channels where a repeat cannot post twice; a refusal fails at once; anything else stays 'unknown'.
const RETRY_MS=[30e3,120e3,600e3],RETRY_WINDOW_MS=50*60e3;
export function undelivered(o:any,error:string,t:any,refused=false,retryable=false){
 let origin:any={};try{origin=JSON.parse(o.origin);}catch{}
 const n=(o.attempts||0)+1,since=Date.parse(o.not_before||o.created);
 if(!refused&&(retryable||channelOf(origin.platform)?.idempotentDelivery)&&n<=RETRY_MS.length&&Date.now()-since<RETRY_WINDOW_MS){
  db.prepare("UPDATE outbox SET status='pending',attempts=?,retry_at=?,error=? WHERE id=?").run(n,new Date(Date.now()+RETRY_MS[n-1]).toISOString(),error,o.id);
  return;
 }
 // A retryable pre-send failure (e.g. prepare failed) is proven not delivered, so mark 'failed' rather than 'unknown'.
 const isFailed=refused||retryable;
 const status=isFailed?'failed':'unknown';
 // Restart recovery has the receipt but no preloaded task. The target chat
 // may be in another space, so reload the source before routing any alert.
 if(!t&&o.task_id)t=db.prepare('SELECT space_id,title,origin FROM tasks WHERE id=?').get(o.task_id);
 const locale=localeForOrigin(origin,t?.space_id);
 const reason=isFailed
  ? refused ? translate(locale,'Platform rejection: ','平台拒绝：') : translate(locale,'Delivery failed: ','发送失败：')
  : translate(locale,'Delivery unconfirmed. Retries stopped to prevent duplicates: ','投递未确认（为避免重复发送不再重试）：');
 db.prepare('UPDATE outbox SET status=?,attempts=?,error=? WHERE id=?').run(status,n,reason+error,o.id);
 event('delivery',translate(locale,isFailed?'Delivery failed: {error}':'Delivery unconfirmed: {error}',
  isFailed?'消息发送失败：{error}':'消息投递未确认：{error}',{error:error.slice(0,200)}),t?.space_id||null,o.task_id);
 // Format the private notice for its own recipient, independently of the failed delivery.
 if(['result','message','question'].includes(o.kind)&&!origin.privateOnly&&!origin.ownerDM){
  const chatRow=origin.appId&&origin.chatId
   ?db.prepare('SELECT name FROM chats WHERE app_id=? AND chat_id=?').get(origin.appId,origin.chatId)
   :null;
  const chatName=String(chatRow?.name||'').trim();
  const source=taskOrigin(t);
  const clean=(s:string)=>String(s||'').replace(/\s+/g,' ').trim();
  const summary=source.platform==='web'&&source.webThread?'':(clean(t?.title)||clean(o.body)).slice(0,60);
  const briefError=clean(error).slice(0,160);
  const permDenied=/\b230035\b|Send Message Permission deny/i.test(String(error||''));
  queuePrivateBrief(()=>{
   const outcome=refused?tr('failed (platform rejected the message)','发送失败（平台拒绝）'):retryable?tr('failed','发送失败'):tr('unconfirmed','未确认送达');
   const task=o.task_id?String(o.task_id).slice(0,8):tr('none','无');
   const target=chatName||(origin.isPrivate
    ?(origin.senderName?tr('DM with {name}','与 {name} 的私聊',{name:origin.senderName}):tr('direct message','私聊'))
    :origin.chatId?tr('group {id}','群 {id}',{id:String(origin.chatId).slice(-8)}):tr('unknown chat','未知会话'));
   const lines=[
    tr('Delivery {outcome} · Target: {target} · Task {task}','消息{outcome} · 目标：{target} · 任务 {task}',{outcome,target,task}),
   ];
   if(summary)lines.push(tr('Summary: {summary}','摘要：{summary}',{summary}));
   if(briefError)lines.push(tr('Reason: {reason}','原因：{reason}',{reason:briefError}));
   if(permDenied)lines.push(tr('Hint: The target group restricts posting. Make the bot a group admin or allow it to post.','提示：目标群限制发言权限，需将机器人设为管理员或放开发言'));
   return lines.join('\n');
  },undefined,spaceOwnerDestination(t?.space_id||origin.configSpace,origin.platform));
 }
}
const dueTime="max(coalesce(not_before,''),coalesce(retry_at,''))";
const dueMessages=db.prepare(`SELECT * FROM outbox INDEXED BY outbox_due WHERE status='pending' AND ${dueTime}<=?
 ORDER BY coalesce(not_before,created),rowid LIMIT 10`);
const earliest=db.prepare(`SELECT ${dueTime} AS due FROM outbox INDEXED BY outbox_due WHERE status='pending' ORDER BY ${dueTime} LIMIT 1`);
let delivering=false,deliverAgain=false,recovered=false;
const blockOutbox=(id:string,error:string)=>db.prepare("UPDATE outbox SET status='blocked',error=? WHERE id=?").run(error,id);
export async function deliverOutbox(){
 // A pass can receive more work while waiting for the channel.
 if(delivering){deliverAgain=true;return;}delivering=true;
 try{
  // A send cut off by a restart may or may not have reached the platform: retried where that is safe, else left for the owner.
  if(!recovered){recovered=true;for(const o of db.prepare("SELECT * FROM outbox WHERE status='sending'").all() as any[])undelivered(o,translate(localeForOrigin(JSON.parse(o.origin)),'The service restarted during delivery. The outcome is unknown.','服务重启时正在投递，结果未确认'),null);}
  for(const o of dueMessages.all(now()) as any[]){
   const origin=JSON.parse(o.origin);
   await withLocale(localeForOrigin(origin),()=>deliverOne(o,origin));
  }
  const next=earliest.get();
  if(next){
   const at=next.due?Date.parse(String(next.due)):0;
   // SQLite compares canonical UTC timestamps lexically. A malformed or offset
   // timestamp must not cause a tight retry loop when it sorts after the cutoff.
   wakeOutbox(Number.isFinite(at)&&(at>Date.now()||String(next.due)<=now())?at:Date.now()+3000);
  }
 }catch(error){
  wakeOutbox(Date.now()+3000);
  throw error;
 }finally{delivering=false;if(deliverAgain){deliverAgain=false;wakeOutbox();}}
}
// The poller can process several accounts in the same pass.
async function deliverOne(o:any,origin:any) {
 let redirected=false;
 // Older operation notifications only kept the approval reference. Recover their source before touching a channel.
 const approval:any=!o.task_id&&o.kind==='opapproval'&&db.prepare('SELECT task_id FROM op_approvals WHERE id=?').get(o.ref);
 const sourceId=o.task_id||approval?.task_id;
 const t:any=sourceId&&db.prepare('SELECT id,space_id,title,taint,origin,mode,approved,session_key,status FROM tasks WHERE id=?').get(sourceId);
 if(o.not_before&&t?.status==='cancelled'){blockOutbox(o.id,tr('The task was cancelled. Its scheduled message will not be sent.','任务已取消，定时消息不再发送'));return;}
 if(origin.test||JSON.parse(t?.origin||'{}').test){
  blockOutbox(o.id,tr('Test messages are shown only in the terminal.','测试任务仅在终端显示'));
  if(t)event('cli_message',o.body,t.space_id,t.id);
  return;
 }
 let c=credential(origin.configSpace,origin.platform);
 // A bot that was removed, replaced or switched off will never deliver this; don't let it hold up the queue.
 if(!c||String(c.appId)!==String(origin.appId)){blockOutbox(o.id,tr('The bot connection was removed or replaced.','机器人连接已删除或已更换'));return;}
 if(!currentChannelRecipient(origin)){blockOutbox(o.id,tr('The member identity or workspace permissions changed.','成员身份或工作空间权限已变更'));return;}
 if(!c.enabled){blockOutbox(o.id,tr('The bot connection is disabled.','机器人连接已停用'));return;}
 if(origin.globalGroup&&!globalGroupAllowed(origin.configSpace,origin.platform,c,origin.chatId)){blockOutbox(o.id,tr('Global access for this group was revoked.','该群的全局权限已撤销'));return;}
 // Group delivery follows what the task actually read: anything beyond this company and shared knowledge goes to the owner only.
 if(t&&o.kind!=='notice'&&!ownerSeat(origin)&&!ownerReleased(t)&&!disclosable(t,origin)){
  const bot=ownerConfig(origin,t.space_id);
  if(!bot){blockOutbox(o.id,tr('No private route to the owner is available.','没有可用的所有者私信入口。'));return;}
  const asker=JSON.parse(t.origin||'{}');if(!asker.isOwner)enqueue(origin,tr('This involves another workspace or private information. The result was forwarded to {owner}.','这项涉及其他公司或私人资料，结果已转给{owner}。',{owner:OWNER}),{kind:'notice'});
  c=bot.config;
  origin={...ownerDestination(bot.space,bot.kind,c),messageId:null};
  o.origin=JSON.stringify(origin);
  redirected=true;
  o.card_scope = null;
  db.prepare('UPDATE outbox SET origin=?,card_scope=NULL WHERE id=?').run(o.origin,o.id);
 }
 const ownerOnly=(t?.space_id==='private'&&origin.isPrivate)||origin.privateOnly;
 if(ownerOnly&&(!isSupervisor(origin.configSpace,origin.platform,c.appId)||!origin.isPrivate||origin.senderId!==c.ownerId||origin.chatId!==c.privateChatId)){blockOutbox(o.id,tr('The destination does not match the private conversation.','私人结果投递边界不匹配'));return;}
 if(origin.ownerDM&&origin.openId!==c.ownerId){blockOutbox(o.id,tr('The recipient does not match the owner.','本人私信对象不匹配'));return;}
 const resume=groupQuietUntil(origin);
 if (resume) {
  // A stale overheard remark or transient progress message should never be replayed at dawn.
  if (origin.ambient || origin.implicit || o.kind==='progress') {
   db.prepare("UPDATE outbox SET status='silent',error=? WHERE id=? AND status='pending'")
    .run(tr('Quiet hours','群聊免打扰'),o.id);
  } else {
   db.prepare("UPDATE outbox SET not_before=? WHERE id=? AND status='pending'").run(resume,o.id);
  }
  return;
 }
 // A previous send in the same batch may have retired this preloaded row.
 if (!db.prepare("UPDATE outbox SET status='sending' WHERE id=? AND status='pending'").run(o.id).changes) return;
 let platformId: string | null;
 let confirmed = false;
 try{
  const files=JSON.parse(o.attachments||'[]') as {path:string,name:string}[];
  // Attachments are read only from the sending task's own folders (checked again here, at the moment of reading).
  const roots=t?taskRoots(t):[];
  const ch=channelOf(origin.platform);if(!ch)throw new Error(tr('Channel not loaded: ','通道未加载：')+origin.platform);
  const send=()=>ch.deliver(c,origin,o,files,roots,()=>{confirmed=true;});
  platformId=await (redirected?withLocale(localeForOrigin(origin),send):send());
 }catch(e:any){
  undelivered(o,String(e?.response?.data?.msg||e?.message||e).slice(0,300),t,!!e?.refused,!!e?.retryable);
  return;
 }
 if (!o.card_scope) {
  db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=? WHERE id=?").run(platformId,now(),o.id);
 } else if (!confirmed || !platformId) {
  // Plain fallback receipts must never accept callbacks for controls that were not sent.
  db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=?,card_scope=NULL,rich=NULL WHERE id=?")
   .run(platformId,now(),o.id);
 } else if (!JSON.parse(o.rich).supersedeKey) {
  db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=? WHERE id=?").run(platformId,now(),o.id);
 } else {
  for (const id of confirmReplacement(o,platformId)) void refreshClosedCard(id);
 }
}

// The queue has one sender. Commit the receipt and retire all earlier controls before any network edit.
// rowid preserves enqueue order even if timestamps tie or a retry was delayed.
function confirmReplacement(o:any,platformId:string): string[] {
 db.exec('SAVEPOINT replace_card');
 try {
  db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=? WHERE id=?").run(platformId,now(),o.id);
  const previous = db.prepare(`UPDATE outbox SET superseded_by=?,rich=json_remove(rich,'$.buttons','$.form'),
      status=CASE WHEN status='pending' THEN 'silent' ELSE status END,
      error=CASE WHEN status='pending' THEN ? ELSE error END
    WHERE card_scope=? AND status IN ('pending','sent') AND superseded_by IS NULL AND card_closed IS NULL
      AND rowid < (SELECT rowid FROM outbox WHERE id=?) RETURNING id,status`)
   .all(o.id,tr('Replaced by a newer card.','已由新卡片替代。'),o.card_scope,o.id);
  db.exec('RELEASE replace_card');
  return previous.filter(row=>row.status==='sent').map(row=>String(row.id));
 } catch (error) {
  db.exec('ROLLBACK TO replace_card; RELEASE replace_card');
  throw error;
 }
}
export async function performTool(w:any,body:any,_saveDoc:any){
 // A channel's own tool (e.g. Feishu's lark), then the core's tools.
 const ct=channelTool(String(body?.tool||''));if(ct)return ct.run(w,body);
 if(body?.tool==='gitlab')return gitlabTool(w,body);
 if(body?.tool==='git')return gitRemoteTool(w,body);
 if(body?.tool==='github')return githubTool(w,body);
 if(body?.tool==='ops')return opsTool(w,body);
 throw Object.assign(new Error(tr('Unknown tool.','未知工具')),{statusCode:400});
}
/** Delivery issues use the affected workspace. General briefings use the supervisor. */
export function queuePrivateBrief(text:string|(()=>string),rich?:RichMessage,origin=spaceOwnerDestination()){
 if(!origin)return;
 const body=typeof text==='function'?withLocale(localeForOrigin(origin),text):text;
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,rich) VALUES(?,?,?,?,?,?)')
  .run(randomUUID(),null,JSON.stringify(origin),body,now(),rich?JSON.stringify(rich):null);
 wakeOutbox();
}

/** Close exact delivery receipts. A late expiration must never retire a newer card
 * just because the same topic key was reused. Replacement is automatic on delivery. */
export type CardCloseState = 'expired' | 'resolved' | 'cancelled';
export type CloseCardsTarget = {
 origin:{platform:string; configSpace:string; appId:string; isPrivate:boolean; senderId?:string;
  chatId?:string; openId?:string; ownerDM?:boolean; teamUserId?:string};
 issuer:string; outboxIds:readonly string[]; state:CardCloseState;
 /** Defaults to the channel workspace. Use the originating task's space for cross-space deliveries. */
 spaceId?:string;
};
export type CloseCardsResult = {closedIds:string[]; patched:number; patchFailed:number};

export async function closeCards(target:CloseCardsTarget):Promise<CloseCardsResult> {
 const invalid=()=>Object.assign(new Error(tr('Invalid card closure.','关闭卡片的参数无效。')),{statusCode:400});
 if (!target) throw invalid();
 const {issuer,outboxIds,state,origin,spaceId}=target;
 if (!origin || ![origin.platform,origin.configSpace,origin.appId].every(v=>typeof v==='string' && !!v)) throw invalid();
 const recipient=cardDestination(origin);
 if (!recipient || !channelOf(origin.platform)?.cards?.includes('close')) throw invalid();
 if (typeof issuer!=='string' || !issuer.trim() || issuer.length>80 ||
     !['expired','resolved','cancelled'].includes(state) || !Array.isArray(outboxIds) ||
     !outboxIds.length || outboxIds.length>100 || outboxIds.some(id=>typeof id!=='string'||!id||id.length>128))
  throw invalid();
 // Only a confirmed private card retains its scope. Issuers are recorded by enqueue,
 // never taken from the action payload. Task-owned buttons and approvals are excluded.
 const ids=[...new Set(outboxIds)];
 const rows=db.prepare(`SELECT id,card_scope FROM outbox WHERE id IN (${ids.map(()=>'?').join(',')})
  AND status='sent' AND platform_message_id IS NOT NULL AND card_scope IS NOT NULL
  AND superseded_by IS NULL AND card_closed IS NULL AND ref IS NULL
  AND kind IN ('notice','result','message') ORDER BY rowid`).all(...ids);
 const closedIds:string[]=[];
 const close=db.prepare(`UPDATE outbox SET card_closed=?,card_scope=NULL,rich=json_remove(rich,'$.buttons','$.form','$.note')
  WHERE id=? AND card_closed IS NULL AND superseded_by IS NULL AND status='sent'`);
 db.exec('SAVEPOINT close_cards');
 try {
  for(const row of rows) {
   const [space,platform,appId,to,taskSpace,source]=JSON.parse(String(row.card_scope));
   if (space!==origin.configSpace || platform!==origin.platform || appId!==origin.appId ||
       taskSpace!==(spaceId??origin.configSpace) || JSON.stringify(to)!==JSON.stringify(recipient) ||
       !source || !['extension','form'].includes(source[0]) || source[1]!==issuer) continue;
   if(close.run(state,row.id).changes) closedIds.push(String(row.id));
  }
  db.exec('RELEASE close_cards');
 } catch(error) {
  db.exec('ROLLBACK TO close_cards; RELEASE close_cards');
  throw error;
 }
 // The database is authoritative even if a remote edit fails or the process exits.
 let patched=0;
 for (const id of closedIds) if (await refreshClosedCard(id)) patched++;
 return {closedIds,patched,patchFailed:closedIds.length-patched};
}

const redrawing = new Set<string>();
async function refreshClosedCard(id: string) {
 // If a patch is in progress its completion will pick up the closed state.
 if (redrawing.has(id)) return;
 try {
  const o:any = db.prepare("SELECT * FROM outbox WHERE id=? AND status='sent' AND (superseded_by IS NOT NULL OR card_closed IS NOT NULL)").get(id);
  if (!o?.platform_message_id || !o.rich) return;
  const origin = JSON.parse(o.origin);
  return await withLocale(localeForOrigin(origin),()=>redrawForRecipient(o,origin,o.body,JSON.parse(o.rich)));
 } catch {
  event('delivery', tr('Could not update the card.','更新卡片失败'));
 }
}
/** Changes the structured form of a message already sent and redraws it where the platform can (a digest card kept
 *  current through the day). False when it can't (not sent yet, no card, platform without redraw): send a new one. */
export async function redrawSent(outboxId: string, rich: RichMessage, body: string): Promise<boolean> {
 const o: any = db.prepare("SELECT * FROM outbox WHERE id=? AND status='sent' AND platform_message_id IS NOT NULL").get(outboxId);
 if (!o || o.superseded_by || o.card_closed) return false;
 const origin = JSON.parse(o.origin || '{}');
 return withLocale(localeForOrigin(origin),()=>redrawForRecipient(o,origin,body,rich));
}
async function redrawForRecipient(o:any,origin:any,body:string,rich:RichMessage) {
 const ch = channelOf(origin.platform);
 const c = ch && credential(origin.configSpace, ch.id);
 if (!currentChannelRecipient(origin) || !ch?.redraw || !c?.enabled || c.appId !== origin.appId || origin.test || redrawing.has(o.id)) return false;
 const task: any = o.task_id && db.prepare('SELECT * FROM tasks WHERE id=?').get(o.task_id);
 if (o.task_id && (!task || JSON.parse(task.origin).test)) return false;
 if (origin.globalGroup && !globalGroupAllowed(origin.configSpace, origin.platform, c, origin.chatId)) return false;
 if (origin.ownerDM && origin.openId !== c.ownerId) return false;
 if (origin.privateOnly || (task?.space_id === 'private' && origin.isPrivate)) {
  if (!origin.isPrivate || !isSupervisor(origin.configSpace, origin.platform, c.appId)
    || c.ownerId !== origin.senderId || c.privateChatId !== origin.chatId) return false;
 }
 if (task && !ownerSeat(origin) && !ownerReleased(task) && !disclosable(task,origin)) return false;
 redrawing.add(o.id);
 try {
  const next = prepareOutbound(origin, body, rich);
  if (!next.rich || outboundCardProblems(origin,task,next.body,next.rich).length) return false;
  if (!o.superseded_by && !o.card_closed) {
   const previous: RichMessage | null = JSON.parse(o.rich || 'null');
   // A cached button callback carries its index. Never reuse it for a different reply.
   if (JSON.stringify(previous?.buttons || []) !== JSON.stringify(next.rich.buttons || [])) return false;
   if (previous?.supersedeKey !== next.rich.supersedeKey ||
       (o.card_scope && previous?.form?.extension !== next.rich.form?.extension)) return false;
  }
  const serialized = JSON.stringify(next.rich);
  await ch.redraw(c, o.platform_message_id, {...o, rich: serialized, body: next.body});
  if (o.superseded_by || o.card_closed) return true;
  // A successful remote edit cannot reopen a concurrently superseded card.
  return !!db.prepare("UPDATE outbox SET rich=?,body=? WHERE id=? AND status='sent' AND platform_message_id=? AND superseded_by IS NULL AND card_closed IS NULL")
   .run(serialized, next.body, o.id, o.platform_message_id).changes;
 } catch {
  event('delivery', tr('Could not update the card.','更新卡片失败'), origin.configSpace, o.task_id || null);
  return false;
 } finally {
  redrawing.delete(o.id);
  if (o.card_scope && !o.superseded_by && !o.card_closed && db.prepare('SELECT 1 FROM outbox WHERE id=? AND (superseded_by IS NOT NULL OR card_closed IS NOT NULL)').get(o.id)) {
   void refreshClosedCard(o.id);
  }
 }
}
