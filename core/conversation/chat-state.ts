// Reading chats from a task (inbox), the guard against agent-to-agent loops (agentBudgetOk), and the dashboard's view
// and settings of collaboration (collabState, saveCollabSettings). Part of the collab facade (collab.ts).
import {db, getSetting, setSetting, event, now, collabSettings} from '../store.ts';
import {HOUR_MS, local} from './chats.ts';
// ---- Patrol, loop guard, dashboard ----

const INBOX_DEFAULT=40;
const INBOX_MAX=100;
const INBOX_TEXT_MAX=1500;
// Messages Herald can read when patrolling. Private-space tasks see every company; others only their own.
export function inbox(w:any,b:any){
 const limit=Math.min(INBOX_MAX,Math.max(1,Number(b?.limit)||INBOX_DEFAULT));
 const params:any[]=[];
 let where='1=1';
 if(w.space_id!=='private'){where+=' AND m.space_id=?';params.push(w.space_id);}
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
const AGENT_RUNS_SQL="SELECT t.usage FROM chat_messages m JOIN tasks t ON t.id=m.task_id WHERE m.app_id=? AND m.chat_id=? "
 +"AND m.sender_type='app' AND m.created>=? AND m.addressed=?";
function runWeight(usage:string|null){
 let usd=0;
 try{usd=Number(JSON.parse(usage||'{}').costUsd)||0;}catch{}
 return Math.max(1,usd/AGENT_REPLY_USD);
}
export function agentBudgetOk(appId:string,chatId:string,addressed=true){
 const since=new Date(Date.now()-HOUR_MS).toISOString();
 const runs=db.prepare(AGENT_RUNS_SQL).all(appId,chatId,since,addressed?1:0) as any[];
 const used=runs.reduce((sum,r)=>sum+runWeight(r.usage),0);
 return used<collabSettings().botRepliesPerHour;
}
const CHATS_SQL="SELECT c.*,(SELECT COUNT(*) FROM chat_messages m WHERE m.app_id=c.app_id AND m.chat_id=c.chat_id) messages "
 +"FROM chats c WHERE c.kind!='p2p' ORDER BY c.last_message DESC NULLS LAST";
const CALLS_SQL="SELECT m.space_id,m.chat_id,c.name chat_name,m.sender_name,m.sender_type,substr(m.text,1,300) text,m.created,"
 +"m.addressed,m.for_owner,m.implicit,m.task_id,m.handled,t.status task_status,t.result task_result FROM chat_messages m "
 +"LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id LEFT JOIN tasks t ON t.id=m.task_id "
 +"WHERE (m.addressed=1 OR m.for_owner=1 OR m.implicit=1) ORDER BY m.created DESC LIMIT 60";
export function collabState(){
 return {
  settings:collabSettings(),
  chats:db.prepare(CHATS_SQL).all(),
  calls:db.prepare(CALLS_SQL).all(),
  agents:db.prepare("SELECT * FROM agents ORDER BY kind,messages DESC LIMIT 80").all(),
 };
}
export function saveCollabSettings(p:any){
 setSetting('collab',{...getSetting('collab',{}),...p});
 event('config','协作设置已更新');
}
