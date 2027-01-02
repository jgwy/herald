import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';

const root=mkdtempSync(join(tmpdir(),'task-event-streams-'));
process.env.HERALD_DATA=root;
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_PROFILE='{"mode":"team","extensions":[]}';
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,actorForUserId,now,taskEvents}=await import('../core/sdk.ts');
const {extensions}=await import('../core/extension-loader.ts');
after(()=>{db.close();rmSync(root,{recursive:true,force:true});});

const spaceId='team', users=['one','two'];
for (const space of [spaceId,'other']) {
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,space,now());
}
for (const userId of users) {
 db.prepare("INSERT INTO users(id,role,display_name,created,updated) VALUES(?,'member',?,?,?)").run(userId,userId,now(),now());
 for (const space of [spaceId,'other']) db.prepare("INSERT INTO space_members VALUES(?,?,'member',?)").run(space,userId,now());
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
    VALUES(?,?,'title','prompt','running','qa',?,?,?)`)
  .run(userId,spaceId,JSON.stringify({platform:'web',userId}),now(),now());
}
const [one,two]=users.map(actorForUserId);

test('subscribers sharing compiled statements recheck role, membership and plugin policy',async()=>{
 let denied=false;
 const calls=[];
 extensions.push({name:'reader-policy',authorize(actor,action,target){
  if(action!=='space.read')return null;
  calls.push({space:target.spaceId,actorSpaces:actor.spaces});
  return denied && actor.userId==='one' ? false : null;
 }});
 try {
  for (const user of [one,two,one]) {
   assert.equal(taskEvents.activity(user,{spaceId}).running,1);
   const page=taskEvents.read(user,{spaceId});
   assert.deepEqual(page.items.map(item=>item.taskId),[user.userId]);
   const idle=taskEvents.read(user,{spaceId,after:page.cursor});
   assert.deepEqual(idle.items,[]);
   assert.notEqual(idle.cursor,page.cursor);
  }
  assert.ok(calls.length>0);
  assert.ok(calls.every(c=>c.space===spaceId && c.actorSpaces.includes('other')));
  denied=true;
  const empty=taskEvents.activity(two,{spaceId});
  assert.throws(()=>taskEvents.read(one,{spaceId}),{code:'EVENT_ACCESS_DENIED'});
  assert.equal(taskEvents.read(two,{spaceId,after:empty.cursor}).items.length,0);
  denied=false;
  db.prepare("UPDATE users SET role='admin' WHERE id='one'").run();
  assert.throws(()=>taskEvents.activity(one,{spaceId}),{code:'EVENT_ACCESS_DENIED'});
  db.prepare("UPDATE users SET role='member' WHERE id='one'").run();
 } finally { extensions.pop(); }
});

test('idle streams detect revocation; resuming skips hidden events and preserves the caller checkpoint',async()=>{
 const start=taskEvents.activity(one,{spaceId});
 const abort=new AbortController();
 const stream=taskEvents.follow(one,{spaceId,after:start.cursor},abort.signal);
 const waiting=stream.next();
 db.prepare("UPDATE tasks SET status='complete' WHERE id='two'").run();
 db.prepare("DELETE FROM space_members WHERE user_id='one' AND space_id=?").run(spaceId);
 try {
  await assert.rejects(waiting,{code:'EVENT_ACCESS_DENIED'});
 } finally { abort.abort(); }
 db.prepare("INSERT INTO space_members VALUES(?,'one','member',?)").run(spaceId,now());
 db.prepare("UPDATE tasks SET status='complete' WHERE id='one'").run();
 const resume=new AbortController();
 const resumed=taskEvents.follow(one,{spaceId,after:start.cursor},resume.signal);
 try {
  const page=(await resumed.next()).value;
  assert.deepEqual(page.items.map(item=>item.taskId),['one']);
  assert.deepEqual(taskEvents.read(one,{spaceId,after:page.cursor}).items,[]);
 } finally { resume.abort(); await resumed.return(); }
});
