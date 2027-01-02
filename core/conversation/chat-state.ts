// Reading chats from a task (inbox), the guard against agent-to-agent loops (agentBudgetOk), and the dashboard's view
// and settings of collaboration (collabState, saveCollabSettings). Part of the collab facade (collab.ts).
import {db, getSetting, setSetting, event, now, collabSettings} from '../store.ts';
import {HOUR_MS, local} from './chats.ts';
import {hasCollabSetting} from './cache-ttl.ts';
import {t as tr} from '../i18n/context.ts';
// ---- Patrol, loop guard, dashboard ----

const INBOX_DEFAULT=40;
const INBOX_MAX=100;
const INBOX_TEXT_MAX=1500;
// Messages Herald can read when patrolling. Private-space tasks see every company; others only their own.
export function inbox(w:any,b:any){
 const limit=Math.min(INBOX_MAX,Math.max(1,Number(b?.limit)||INBOX_DEFAULT));
 const params:any[]=[];
 let where='1=1';
 if(w.space_id!=='private'||JSON.parse(w.task?.origin||'{}').platform==='web'){where+=' AND m.space_id=?';params.push(w.space_id);}
 else if(b?.spaceId){where+=' AND m.space_id=?';params.push(String(b.spaceId));}
 if(b?.chatId){where+=' AND m.chat_id=?';params.push(String(b.chatId));}
 if(b?.since){where+=' AND m.created>?';params.push(new Date(b.since).toISOString());}
 if(b?.addressedOnly)where+=' AND (m.addressed=1 OR m.for_owner=1 OR m.implicit=1)';
 if(b?.unanswered)where+=' AND m.addressed=1 AND m.task_id IS NULL AND m.handled IS NULL';
 const sql='SELECT m.space_id,m.chat_id,c.name chat_name,c.kind chat_kind,m.message_id,m.sender_id,m.sender_name,m.sender_type,m.text,'
  +'m.created,m.addressed,m.for_owner,m.task_id,t.status task_status FROM chat_messages m '
  +'LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id LEFT JOIN tasks t ON t.id=m.task_id '
  +`WHERE ${where} AND c.kind!='p2p' ORDER BY m.created DESC LIMIT ?`;
 const rows=db.prepare(sql).all(...params,limit) as any[];
 const at=now();
 const messages=rows.reverse().map(r=>({
  ...r,created:local(r.created),text:r.text.slice(0,INBOX_TEXT_MAX),addressed:!!r.addressed,forOwner:!!r.for_owner,
 }));
 return {now:at,messages,spaces:[...new Set(rows.map(r=>r.space_id))]};
}


// Loop guard: at most N replies per hour to other agents in one chat, and never to our own messages.
// Overheard rounds on bots' messages count only against the overheard budget, so they never use up the replies to a bot
// that @s Herald (otherwise overheard rounds can fill the hour and leave a bot's @ unanswered).
// A run counts by what it cost as well: each AGENT_REPLY_USD of model work is one reply (at least one per run), since a
// bot's status lines can start many expensive runs while staying within the count limit.
// Cost is Claude's costUsd; runs that have not finished yet, and metered runs (billed in another currency), count as one.
const AGENT_REPLY_USD=2;
const STANDING_GRANT_BUDGET_MIN=100;
const STANDING_GRANT_BUDGET_MULT=5;
const AGENT_RUNS_SQL="SELECT t.usage FROM chat_messages m JOIN tasks t ON t.id=m.task_id WHERE m.app_id=? AND m.chat_id=? "
 +"AND m.sender_type='app' AND m.created>=? AND m.addressed=?";
function runWeight(usage:string|null){
 let usd=0;
 try{usd=Number(JSON.parse(usage||'{}').costUsd)||0;}catch{}
 return Math.max(1,usd/AGENT_REPLY_USD);
}
/** Code-level ignored sender/bot list: exact senderId match (e.g. spam bots). */
export function isIgnoredSender(senderId?:string|null):boolean{
 const id=String(senderId||'').trim();
 if(!id)return false;
 const list=collabSettings().ignoredSenders;
 return Array.isArray(list)&&list.some((x:unknown)=>typeof x==='string'&&x.trim()===id);
}
function hasChatStandingGrant(chatId:string):boolean{
 if(!chatId)return false;
 const list=getSetting('standingGrants',[]);
 if(!Array.isArray(list))return false;
 const ts=Date.now();
 return list.some((g:any)=>g&&(!g.expires||Date.parse(g.expires)>ts)&&Array.isArray(g.where)&&g.where.includes(chatId));
}
/** Effective hourly bot-reply budget for one chat; null means unlimited (chatBotBudgets[chatId] === 0). */
export function effectiveBotBudget(chatId:string):number|null{
 const s=collabSettings();
 const map=s.chatBotBudgets;
 if(map&&typeof map==='object'&&Object.hasOwn(map,chatId)){
  const v=Number(map[chatId]);
  if(Number.isFinite(v)&&v>=0)return v===0?null:Math.floor(v);
 }
 const base=Number(s.botRepliesPerHour??20);
 if(hasChatStandingGrant(chatId))return Math.max(base*STANDING_GRANT_BUDGET_MULT,STANDING_GRANT_BUDGET_MIN);
 return base;
}
export function agentBudgetOk(appId:string,chatId:string,addressed=true){
 const limit=effectiveBotBudget(chatId);
 if(limit===null)return true;
 const since=new Date(Date.now()-HOUR_MS).toISOString();
 const runs=db.prepare(AGENT_RUNS_SQL).all(appId,chatId,since,addressed?1:0) as any[];
 const used=runs.reduce((sum,r)=>sum+runWeight(r.usage),0);
 return used<limit;
}
const chatsSql = (includePrivate: boolean) => "SELECT c.*,(SELECT COUNT(*) FROM chat_messages m WHERE m.app_id=c.app_id AND m.chat_id=c.chat_id) messages "
 +`FROM chats c WHERE c.kind!='p2p' ${includePrivate ? '' : "AND c.space_id!='private'"} ORDER BY c.last_message DESC NULLS LAST`;
const CHATS_SQL = chatsSql(true);
const GROUP_CHATS_SQL = chatsSql(false);
const callsSql = (includePrivate: boolean) => "SELECT m.id,m.space_id,m.chat_id,c.name chat_name,m.sender_name,m.sender_type,substr(m.text,1,300) text,m.created,"
 +"m.addressed,m.for_owner,m.implicit,m.task_id,m.handled,t.status task_status,t.result task_result FROM chat_messages m "
 +"LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id LEFT JOIN tasks t ON t.id=m.task_id "
 +`WHERE (m.addressed=1 OR m.for_owner=1 OR m.implicit=1) ${includePrivate ? '' : "AND m.space_id!='private' AND c.kind!='p2p'"} ORDER BY m.created DESC LIMIT 60`;
const CALLS_SQL = callsSql(true);
const GROUP_CALLS_SQL = callsSql(false);
// Keep saved values across upgrades, but expose controls only when usable.
export function visibleCollabSettings(){
 const settings=collabSettings();
 for(const key of Object.keys(settings))if(!hasCollabSetting(key))delete settings[key];
 return settings;
}
export function collabState(includePrivate = false){
 const raw = visibleCollabSettings();
 return {
  settings:{chatBotBudgets:{},ignoredSenders:[],...raw},
  chats:db.prepare(includePrivate ? CHATS_SQL : GROUP_CHATS_SQL).all(),
  calls:db.prepare(includePrivate ? CALLS_SQL : GROUP_CALLS_SQL).all(),
  agents:db.prepare("SELECT * FROM agents ORDER BY kind,messages DESC LIMIT 80").all(),
 };
}
export function pendingCollabCount(includePrivate = false): number {
 const row = db.prepare(`SELECT COUNT(*) n FROM (
  SELECT m.addressed,m.task_id,m.handled FROM chat_messages m
  LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id
  WHERE (m.addressed=1 OR m.for_owner=1 OR m.implicit=1) ${includePrivate ? '' : "AND m.space_id!='private' AND c.kind!='p2p'"}
  ORDER BY m.created DESC LIMIT 60
 ) WHERE addressed=1 AND task_id IS NULL AND handled IS NULL`).get() as any;
 return Number(row?.n || 0);
}
export function dismissCollabCall(
 id: string,
 includePrivate = false,
 allowedSpaces?: Iterable<string>,
): {spaceId: string} | null {
 const spaces = allowedSpaces ? JSON.stringify([...allowedSpaces]) : null;
 const row = db.prepare(`UPDATE chat_messages SET handled='dismissed'
  WHERE id=? AND addressed=1 AND task_id IS NULL AND handled IS NULL
    AND (?=1 OR (space_id!='private' AND EXISTS (SELECT 1 FROM chats c WHERE c.app_id=chat_messages.app_id AND c.chat_id=chat_messages.chat_id AND c.kind!='p2p')))
    AND (? IS NULL OR space_id IN (SELECT value FROM json_each(?)))
  RETURNING space_id`)
  .get(id, includePrivate ? 1 : 0, spaces, spaces) as {space_id?: string} | undefined;
 return row?.space_id ? {spaceId: String(row.space_id)} : null;
}
export function saveCollabSettings(p:any){
 // Older clients submit the whole form. Keep changes to supported fields.
 const patch=Object.entries(p).filter(([key])=>hasCollabSetting(key));
 if(!patch.length&&Object.keys(p).length)throw Object.assign(new Error(tr('This host does not support these session settings.','当前服务不支持这些会话设置。')),{statusCode:400});
 const next={...getSetting('collab',{}),...Object.fromEntries(patch)};
 if(Array.isArray(next.ignoredSenders)){
  next.ignoredSenders=[...new Set(next.ignoredSenders.map((x:unknown)=>String(x||'').trim()).filter(Boolean))];
 }
 setSetting('collab',next);
 event('config','协作设置已更新');
}
