import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dir=mkdtempSync(join(tmpdir(),'dashboard-visibility-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,listeners}=await import('../core/store.ts');
const {actorForUserId}=await import('../core/auth/actor.ts');
const {stateRoutes}=await import('../core/api/state.ts');
const {startSession}=await import('../core/api/auth.ts');
function cookiesFor(user){
 const cookies={};
 startSession({setCookie(key,value){cookies[key]=value;}},user);
 return cookies;
}
const {withLocale}=await import('../core/i18n/server.ts');
const routes={};
stateRoutes({get:(path,handler)=>{routes[path]=handler;}});
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
const stamp=now();
for(const name of ['recent','older','hidden']) {
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(name,name,stamp);
}
for(const name of ['alex','sam']) {
 db.prepare("INSERT INTO users(id,role,display_name,created,updated) VALUES(?,'member',?,?,?)").run(name,name,stamp,stamp);
 db.prepare("INSERT INTO space_members VALUES('recent',?,'member',?)").run(name,stamp);
}
db.prepare("INSERT INTO space_members VALUES('older','alex','viewer',?)").run(stamp);

test('dashboard reserves each authorized space, orders ties by ID and reflects permission changes',async()=>{
 const put=db.prepare("INSERT INTO documents(id,space_id,title,body,source,version,updated) VALUES(?,?,'Notes','body','manual',1,?)");
 db.exec('BEGIN');
 for(const [space,count,at] of [['recent',750,stamp],['older',160,'2020-04-03'],['hidden',700,'2999-01-01']]) {
  for(let i=0;i<count;i++)put.run(space+'-'+i,space,at);
 }
 db.exec('COMMIT');
 const read=(user,locale)=>withLocale(locale,()=>routes['/api/state']({actor:actorForUserId(user)}));
 const [alex,sam]=await Promise.all([read('alex','en'),read('sam','zh-CN')]);
 assert.equal(alex.locale,'en');
 assert.equal(sam.locale,'zh-CN');
 const expected=(space,n)=>db.prepare('SELECT id FROM documents WHERE space_id=? ORDER BY updated DESC,id DESC LIMIT ?').all(space,n).map(r=>r.id);
 const global=expected('recent',500);
 assert.deepEqual(sam.documents.map(d=>d.id),global);
 assert.deepEqual(alex.documents.map(d=>d.id),[...global,...expected('older',100)]);
 assert.ok(alex.documents.every(d=>d.body===undefined));
 db.exec("DELETE FROM space_members WHERE space_id='older'");
 assert.deepEqual((await read('alex','en')).documents.map(d=>d.id),global);
});

test('coalesced events are scoped to the caller and reauthorized at flush time',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 async function open(user){
  const raw=new EventEmitter(),writes=[];
  await routes['/api/events']({actor:actorForUserId(user),cookies:cookiesFor(user),raw},{hijack(){},raw:{
   writeHead(){},write(payload){writes.push(payload);return true;},end(){raw.emit('close');},
  }});
  t.after(()=>raw.emit('close'));
  writes.length=0;
  return writes;
 }
 const alex=await open('alex'),sam=await open('sam');
 for(const user of ['alex','sam']){
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
    VALUES(?,'recent','Demo','Body','queued','work',?,?,?)`).run(user,JSON.stringify({platform:'web',userId:user,webThread:user}),stamp,stamp);
 }
 const notify=(kind,id)=>{for(const listener of listeners)listener(kind,'recent',id);};
 for(let i=0;i<500;i++)notify('task','alex');
 notify('question','alex');
 notify('progress','alex');
 notify('progress','sam');
 t.mock.timers.tick(1500);
 assert.deepEqual(alex,['event: update\ndata: {"kinds":["task","progress"]}\n\n']);
 assert.deepEqual(sam,['event: update\ndata: {"kinds":["progress"]}\n\n']);
 notify('task','alex');
 notify('task','sam');
 db.exec("DELETE FROM space_members WHERE user_id='alex'");
 t.mock.timers.tick(1500);
 assert.equal(alex.length,1);
 assert.equal(sam.length,2);
 notify('task','sam');
 db.exec("UPDATE users SET status='disabled' WHERE id='sam'");
 t.mock.timers.tick(1500);
 assert.equal(sam.length,2);
});

test('a revoked session and a stalled stream both release their listeners',async t=>{
 t.mock.timers.enable({apis:['setInterval','setTimeout']});
 const initial=listeners.size;
 for (const stalled of [true,false]) {
  const raw=new EventEmitter();
  let closed=0;
  const close=()=>{closed++;raw.emit('close');};
  await routes['/api/events']({actor:actorForUserId('owner'),cookies:cookiesFor('owner'),raw},{
   hijack(){},raw:{writeHead(){},write(){return !stalled;},end:close,destroy:close}
  });
  if (!stalled) {
   assert.equal(listeners.size,initial+1);
   db.exec("DELETE FROM sessions WHERE user_id='owner'");
   t.mock.timers.tick(20000);
  }
  assert.equal(closed,1);
  assert.equal(listeners.size,initial);
 }
});

test('new spaces invalidate unrestricted owner views without expanding restricted sessions',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const subscribe=async actor=>{
  const raw=new EventEmitter(),writes=[];
  await routes['/api/events']({actor,cookies:cookiesFor('owner'),raw},{hijack(){},raw:{
   writeHead(){},write(text){ writes.push(text);return true; },end(){raw.emit('close');},
  }});
  t.after(()=>raw.emit('close'));
  writes.length=0;
  return writes;
 };
 const owner=actorForUserId('owner');
 const full=await subscribe(owner),limited=await subscribe({...owner,spaces:['older']});
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('fresh','Fresh','company',?)").run(now());
 for(const notify of listeners)notify('space','fresh',null);
 t.mock.timers.tick(1500);
 assert.deepEqual(full,['event: update\ndata: {"kinds":["space"]}\n\n']);
 assert.deepEqual(limited,[]);
});
