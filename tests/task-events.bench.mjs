// Standalone benchmark using a temporary team database. No server or workers are started.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root=mkdtempSync(join(tmpdir(),'task-event-bench-'));
process.env.HERALD_DATA=root;
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_PROFILE='{"mode":"team","extensions":[]}';
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,actorForUserId,taskEvents}=await import('../core/sdk.ts');
const {extensions}=await import('../core/extension-loader.ts');
try {
 const spaces=64,members=1000,subscriptions=128,spaceId='group-0',stamp=now();
 const insertSpace=db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)");
 const insertUser=db.prepare("INSERT INTO users(id,role,display_name,created,updated) VALUES(?,'member',?,?,?)");
 const assign=db.prepare("INSERT INTO space_members VALUES(?,?,'member',?)");
 db.exec('BEGIN');
 for (let i=0;i<spaces;i++) insertSpace.run('group-'+i,'Group '+i,stamp);
 for (let i=0;i<members;i++) {
  const name='member-'+i;
  insertUser.run(name,name,stamp,stamp);
  for (let j=0;j<spaces;j++) assign.run('group-'+j,name,stamp);
 }
 db.exec('COMMIT');
 extensions.push({name:'access',authorize(){return null;}});
 const viewers=Array.from({length:subscriptions},(_,i)=>actorForUserId('member-'+i));
 const cursors=viewers.map(viewer=>taskEvents.read(viewer,{spaceId}).cursor);
 const initial=[...cursors];
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('task',?,'task','prompt','running','qa',?,?,?)")
  .run(spaceId,JSON.stringify({platform:'chat',chatId:'team',senderId:'person'}),stamp,stamp);
 for (const [i,viewer] of viewers.entries()) {
  const page=taskEvents.read(viewer,{spaceId,after:cursors[i]});
  assert.equal(page.items.length,1);
  cursors[i]=page.cursor;
 }
 function measure(fn) {
  const times=[];
  for(let rep=0;rep<5;rep++) {
   const from=performance.now();
   for (let i=0;i<subscriptions;i++) fn(i);
   times.push(performance.now()-from);
  }
  return Number(times.sort((a,b)=>a-b)[2].toFixed(2));
 }
 const idleMs=measure(i=>{
  const page=taskEvents.read(viewers[i],{spaceId,after:cursors[i]});
  assert.equal(page.items.length,0);
  cursors[i]=page.cursor;
 });
 const activityMs=measure(i=>assert.equal(taskEvents.activity(viewers[i],{spaceId}).running,1));
 const replayMs=measure(i=>assert.equal(taskEvents.read(viewers[i],{spaceId,after:initial[i]}).items.length,1));
 console.log(JSON.stringify({spaces,members,subscriptions,idleMs,activityMs,replayMs}));
} finally {
 db.close();
 rmSync(root,{recursive:true,force:true});
}
