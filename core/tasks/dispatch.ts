// The in-process scheduler: kick() asks for a pass, dispatchPass()/pickNext() choose what may start now, armWake()
// sets the timer for the next scheduled wake. Part of the scheduler facade (scheduler.ts).
import {event} from '../store.ts';
import {collabSettings, db, now} from '../store.ts';
import {inProcessMayStart} from './longwake.ts';
import {randomBytes} from 'node:crypto';
import {maintenance, running} from './lifecycle.ts';
import {startTask} from './start.ts';
// ---------- scheduler ----------
// One in-process scheduler for all scenes. kick() runs a pass soon (calls coalesce); after each pass a timer is set for
// the next scheduled wake, never more than a minute away. A pass starts every task it may start right now: live
// messages first (oldest first, across scenes), a busy conversation's new message in a fork of it, and background
// knowledge work in at most one slot while one stays free for live messages. Starting is not awaited in the pass:
// each start holds a placeholder in `running`, so capacity and busy conversations are counted from the first moment.
let passPending=false,passRunning=false,passAgain=false,wakeTimer:NodeJS.Timeout|null=null;
export const cooldown=new Map<string,number>();
export function kick(){
 if(passPending)return;
 passPending=true;
 setImmediate(()=>{passPending=false;void dispatchPass();});
}
// Someone is waiting for this answer right now: a person's message in a chat (not overheard, not from a bot), a CLI
// request or a dashboard task. Scheduled wakes, knowledge work and bot messages are not interactive.
export function interactive(x:any){
 if(x.mode==='distill'||x.status!=='queued')return false;
 let o:any={};
 try{o=JSON.parse(x.origin||'{}');}catch{}
 return !o.implicit&&(!!o.cli||o.platform==='dashboard'||(!!o.chatId&&o.senderType!=='app'));
}
const SQL_RUNNABLE="SELECT * FROM tasks WHERE status='queued' OR (status='scheduled' AND next_wake<=?) ORDER BY created";
export function pickNext(skip:Set<string>){
 // maxParallel slots for everything, plus one reserved for interactive messages, used only when the others are full.
 const max=collabSettings().maxParallel;
 if(running.size>max)return null;
 const reserveOnly=running.size>=max;
 const workers=[...running.values()];
 const busyKeys=new Set(workers.map((p:any)=>p.sessionKey));
 const background=workers.filter((p:any)=>p.background).length;
 const startable=(x:any)=>!running.has(x.id)
  &&!skip.has(x.id)
  &&!((cooldown.get(x.id)||0)>Date.now())
  &&(!reserveOnly||interactive(x))
  &&(x.status!=='scheduled'||inProcessMayStart(x));
 const queued=(db.prepare(SQL_RUNNABLE).all(now()) as any[]).filter(startable);
 const free=(x:any)=>!busyKeys.has(x.session_key||x.id);
 let t:any=queued.find(x=>x.mode!=='distill'&&free(x));
 // A message whose conversation is busy runs in a fork of that conversation instead of waiting.
 if(!t){
  const f=queued.find(x=>x.mode!=='distill'&&x.status==='queued'&&x.session_key&&!x.attempts&&JSON.parse(x.origin||'{}').chatId);
  if(f){
   f.session_key=`${f.session_key}~p${randomBytes(3).toString('hex')}`;
   db.prepare('UPDATE tasks SET session_key=? WHERE id=?').run(f.session_key,f.id);
   t=f;
  }
 }
 if(!t&&background===0&&running.size<max-1)t=queued.find(x=>x.mode==='distill'&&free(x));
 return t||null;
}
export async function dispatchPass(){
 if(passRunning){passAgain=true;return;}
 passRunning=true;
 try{
  const tried=new Set<string>();
  while(!maintenance){
   const t=pickNext(tried);
   if(!t)break;
   tried.add(t.id);
   void startTask(t.space_id,t).catch(e=>{
    running.delete(t.id);
    console.error('[startTask]',t.id,String(e?.message||e).slice(0,300));
   });
  }
 }catch(e:any){event('error','调度失败：'+String(e?.message||e).slice(0,200));}
 finally{
  passRunning=false;
  if(passAgain){passAgain=false;kick();}
  armWake();
 }
}
export function armWake(){
 if(wakeTimer)clearTimeout(wakeTimer);
 const next:any=db.prepare("SELECT MIN(next_wake) at FROM tasks WHERE status='scheduled'").get();
 const delay=next?.at?Math.max(500,Math.min(60000,Date.parse(next.at)-Date.now()+250)):60000;
 wakeTimer=setTimeout(kick,delay);
}
