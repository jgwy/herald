// Exercise the real route and event listeners with temporary, synthetic workspace data.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {EventEmitter} from 'node:events';
import {mock} from 'node:test';

const dir=mkdtempSync(join(tmpdir(),'workspace-load-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db, now, listeners}=await import('../core/store.ts');
const {actorForUserId}=await import('../core/auth/actor.ts');
const {stateRoutes}=await import('../core/api/state.ts');
const {startSession}=await import('../core/api/auth.ts');
function cookiesFor(user){
 const cookies={};
 startSession({setCookie(key,value){cookies[key]=value;}},user);
 return cookies;
}
const app=Fastify(), connections=[];
try {
 const stamp=now();
 db.exec('BEGIN');
 const space=db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)");
 for(let i=0;i<10;i++)space.run('space'+i,'Space '+i,stamp);
 const user=db.prepare("INSERT INTO users(id,role,display_name,created,updated) VALUES(?,'member','Reader',?,?)");
 const grant=db.prepare("INSERT INTO space_members VALUES(?,?,'member',?)");
 for(let i=0;i<100;i++){
  user.run('reader'+i,stamp,stamp);
  for(let j=0;j<5;j++)grant.run('space'+j,'reader'+i,stamp);
 }
 const docs=db.prepare("INSERT INTO documents(id,space_id,title,body,source,version,updated) VALUES(?,?,'Notes',?,'manual',1,?)");
 const count=100000;
 const body='x'.repeat(1024);
 for(let i=0;i<count;i++) docs.run('page'+i,'space'+i%10,body,new Date(Date.now()-i*1000).toISOString());
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
  VALUES('live','space0','Sample','text','running','qa','{"chatId":"room"}',?,?)`).run(stamp,stamp);
 db.exec('COMMIT');
 app.addHook('onRequest',async req=>{req.actor=actorForUserId(req.headers.reader);});
 stateRoutes(app);
 await app.ready();
 db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
 const times=[];
 for(let i=0;i<11;i++){
  const start=performance.now();
  const response=await app.inject({url:'/api/state',headers:{reader:'reader'+i}});
  times.push(performance.now()-start);
  assert.equal(response.statusCode,200);
  assert.equal(response.json().documents.length,500);
 }
 mock.timers.enable({apis:['setTimeout']});
 const routes={};
 let updates=0;
 stateRoutes({get:(path,handler)=>{routes[path]=handler;}});
 for(let i=0;i<100;i++){
  const raw=new EventEmitter();
  connections.push(raw);
  await routes['/api/events']({actor:actorForUserId('reader'+i),cookies:cookiesFor('reader'+i),raw},{hijack(){},raw:{writeHead(){},write(){updates++;return true;}}});
 }
 updates=0;
 const start=performance.now();
 for(let i=0;i<500;i++)for(const listener of listeners)listener('task','space0','live');
 const enqueueMs=performance.now()-start;
 mock.timers.tick(1500);
 const totalMs=performance.now()-start;
 assert.equal(updates,connections.length);
 const rollup='/proc/self/smaps_rollup';
 const pss=existsSync(rollup)?readFileSync(rollup,'utf8').match(/^Pss:\s+(\d+)/m):null;
 const pssMiB=pss?Number(pss[1])/1024:undefined;
 console.log(JSON.stringify({pssMiB,documentBytes:body.length,documents:count,visible:count/2,medianDashboardMs:times.sort((a,b)=>a-b)[5],
  clients:connections.length,events:500,updates,enqueueMs,totalMs}));
} finally {
 for(const c of connections)c.emit('close');
 mock.timers.reset();
 await app.close();
 db.close();
 rmSync(dir,{recursive:true,force:true});
}
