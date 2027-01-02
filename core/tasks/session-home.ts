import {localeForTask, translate} from '../i18n/server.ts';
// A conversation's folder on disk (prepareSessionHome): notes inherited from a fork's parent or the previous
// generation, and moving a large conversation to its next generation (freshenColdSession).
// Part of the scheduler facade (scheduler.ts).
import {event} from '../store.ts';
import {chmodSync, chownSync, existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {db, root} from '../store.ts';
import {type LoadedHarness} from '../harness.ts';
import {join} from 'node:path';
import {readFileIn} from '../container/files.ts';
import {rotationTokens, sessionBase, sessionKeyFor} from '../conversation/chats.ts';
import {rotateSession} from '../store.ts';
export function inheritNotes(fromHome:string,home:string){
 try{
  writeFileSync(join(home,'notes.md'),readFileIn([fromHome],join(fromHome,'notes.md'),2*1024*1024));
  chownSync(join(home,'notes.md'),10001,10001);
 }catch{/* No usable notes there. */}
}
// Generation number of a rotated session folder ('<key>-g<n>', or '<thread key>-r<n>' in a topic thread); 0 for the first one.
const ROTATED=/-([gr])(\d+)$/;
const generation=(dir:string)=>Number(dir.match(ROTATED)?.[2])||0;
export function prepareSessionHome(space:string,sessionKey:string,h?:LoadedHarness|null,sessionScope?:string){
 const home=join(root,'spaces',space,'sessions',sessionKey),freshHome=!existsSync(home);
 mkdirSync(home,{recursive:true,mode:0o770});
 chownSync(home,10001,10001);
 // Group-writable so server-run tools (uid 10003, group 10001) can work in the session too.
 chmodSync(home,0o770);
 // A fork starts from the busy conversation it branched off: same notes, and a harness that can fork its native session
 // (Claude's --fork-session) resumes the parent's.
 const forkFrom=sessionKey.includes('~')&&!h?.hasSession(home,sessionKey,sessionScope)?sessionKey.slice(0,sessionKey.lastIndexOf('~')):null;
 const sessions=join(root,'spaces',space,'sessions');
 if(forkFrom&&freshHome)inheritNotes(join(sessions,forkFrom),home);
 // A rotated session keeps the conversation notes of the previous generation.
 const rotated=sessionKey.match(ROTATED);
 if(freshHome&&rotated){
  const base=sessionKey.replace(ROTATED,'');
  const sibling=(d:string)=>d.startsWith(base+'-'+rotated[1])&&ROTATED.test(d)&&d.replace(ROTATED,'')===base;
  const prev=readdirSync(sessions)
   .filter(d=>(d===base||sibling(d))&&d!==sessionKey&&existsSync(join(sessions,d,'notes.md')))
   .sort((a,b)=>generation(b)-generation(a))[0];
  if(prev)inheritNotes(join(sessions,prev),home);
 }
 return {home,forkFrom};
}
// Rotate conversations as needed and preserve continuity through notes and handoff.
// Forks of a busy conversation keep the cached prefix.
const LAST_RUN_SQL="SELECT origin,usage,updated,executor,execution_profile,execution_provider,execution_role FROM tasks WHERE space_id=? AND session_key=? AND usage IS NOT NULL AND mode!='distill' ORDER BY updated DESC,rowid DESC LIMIT 1";
export function freshenColdSession(t:any){
 const key=String(t.session_key||'');
 if(!key||key.includes('~')||t.mode==='distill')return;
 const last:any=db.prepare(LAST_RUN_SQL).get(t.space_id,key);
 if(!last)return;
 // Use the same generation counter as sessionKeyFor. Non-chat keys receive a suffix.
 let origin:any={};
 try{origin=JSON.parse(t.origin||'{}');}catch{}
 const base=sessionBase(t.space_id,origin);
 const context=rotationTokens(t.space_id,key,last,!!base);
 if(!context)return;
 let next='';
 if(base){
  // An earlier result or explicit reset may already have advanced the generation.
  next=sessionKeyFor(t.space_id,origin,key);
  if(next===key){
   rotateSession(base);
   next=sessionKeyFor(t.space_id,origin,key);
  }
 }
 if(!next||next===key){
  const m=key.match(/^(.*)-r(\d+)$/);
  next=m?`${m[1]}-r${Number(m[2])+1}`:`${key}-r1`;
 }
 db.prepare('UPDATE tasks SET session_key=? WHERE id=?').run(next,t.id);
 t.session_key=next;
 event('progress',translate(localeForTask(t), "Starting a fresh session after {first}k tokens. Notes and handoff are preserved.", "上下文已达 {first}k token，本轮开启新会话并保留笔记与交接", {first: Math.round(context/1000)}),t.space_id,t.id);
}
