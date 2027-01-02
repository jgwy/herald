import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const dir=mkdtempSync(join(tmpdir(),'memory-consistency-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32));
const {db,now}=await import('../core/store.ts');
const {recordEpisode,memoryFor,memoryDirFor,recall}=await import('../core/knowledge/memory.ts');
const {hookOrigin}=await import('../core/access/who.ts');
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});

const space='sample';
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,space,now());
const origin={platform:'chat',appId:'app',chatId:'room_3',configSpace:space};
const task=(o=origin,s=space)=>({id:'new-turn',space_id:s,mode:'qa',title:'ProjectNote',prompt:'ProjectNote',origin:JSON.stringify(o)});
function add(id,status,result,from=origin){
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,'ProjectNote','ProjectNote',?,'qa',?,?,?,?)")
  .run(id,space,status,JSON.stringify(from),result,now(),now());
 recordEpisode(id);
}

test('superseded snapshots stay out of explicit search; direct reads reflect the task',()=>{
 add('past-cancel','scheduled','future work');
 add('past-blocked','blocked','obsolete error');
 db.exec("UPDATE tasks SET status='cancelled' WHERE id='past-cancel'");
 db.exec("UPDATE tasks SET status='complete',result='new outcome' WHERE id='past-blocked'");
 assert.equal(recall({task:task()},{query:'ProjectNote'}).count,0);
 assert.equal(recall({task:task()},{id:'past-cancel'}).status,'cancelled');
 const current=recall({task:task()},{id:'past-blocked'});
 assert.equal(current.status,'complete');
 assert.equal(current.answer,'new outcome');
 recordEpisode('past-cancel');
 recordEpisode('past-blocked');
 const attached=memoryFor(task(),true);
 assert.match(attached,/new outcome/);
 assert.doesNotMatch(attached,/obsolete error|future work/);
 assert.equal(memoryFor({...task(),title:'UnrelatedTopic',prompt:'UnrelatedTopic'},true),'');
 assert.equal(recall({task:task()},{query:'outcome'}).count,1);
 assert.equal(recall({task:task()},{query:'ProjectNote'}).count,2);
});

test('scoped connections, shared turns and hooks cannot read ordinary team memory',()=>{
 add('scope-test','complete','other team content');
 for(const o of [{...origin,connectionGrantId:'binding'},{...origin,isOwner:true,isPrivate:true,sharedThread:true},hookOrigin('example',{id:'peer'},'event')]){
  assert.equal(memoryDirFor(task(o)),null);
  assert.equal(memoryFor(task(o),true),'');
  assert.equal(recall({task:task(o)},{query:'other team content'}).count,0);
  assert.throws(()=>recall({task:task(o)},{id:'scope-test'}),{statusCode:404});
 }
});

test('short memory identifiers are literal and must uniquely identify an accessible task',()=>{
 add('view-one','complete','one');
 add('view-two','complete','two');
 add('view-two-suffix','complete','suffix');
 for(const id of ['view','vi__','vi%%'])assert.throws(()=>recall({task:task()},{id}),{statusCode:404});
 assert.equal(recall({task:task()},{id:'#view-two'}).answer,'two');
 add('view-secret','running','',{...origin,test:true});
 assert.throws(()=>recall({task:task()},{id:'view-secret'}),{statusCode:404});
});

test('silent turns recall only delivered replies to the original audience',()=>{
 add('silent-turn','complete','[静默]');
 const send=db.prepare("INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,'silent-turn',?,?,?,'message',?)");
 const at=now();
 for(const [body,status,target] of [
  ['first','sent',origin],['pending','pending',origin],['failed','failed',origin],
  ['other chat','sent',{...origin,chatId:'room_4'}],['owner only','sent',{...origin,isPrivate:true}],
  ['other bot','sent',{...origin,appId:'other'}],['other channel','sent',{...origin,platform:'other'}],
  ['second','sent',origin],
 ])send.run(body,JSON.stringify(target),body,at,status);
 recordEpisode('silent-turn');
 assert.equal(recall({task:task()},{id:'silent-turn'}).answer,'first second');
 assert.equal(db.prepare("SELECT outcome FROM episodes WHERE task_id='silent-turn'").get().outcome,'first second');
 assert.throws(()=>recall({task:task(origin,'another')},{id:'silent-turn'}),{statusCode:404});
 db.exec("UPDATE tasks SET result='final answer' WHERE id='silent-turn'");
 assert.equal(recall({task:task()},{id:'silent-turn'}).answer,'final answer');
});

test('ranking sees only match signals from visible episodes and cannot introduce records',async()=>{
 const {registerMemoryRanker}=await import('../core/knowledge/memory/ranking.ts');
 add('near-visible','complete','DeltaShape nearby');
 add('away-visible','complete','DeltaShape elsewhere',{...origin,chatId:'room_4'});
 add('web-hidden','complete','DeltaShape hidden',{platform:'web',userId:'other',webThread:'personal'});
 add('old-revision','scheduled','DeltaShape stale');
 db.exec("UPDATE tasks SET status='running' WHERE id='old-revision'");
 const run=()=>recall({task:task()},{query:'DeltaShape'}).items;
 const baseline=run();
 assert.deepEqual(baseline.map(i=>i.id).sort(),['away-vis','near-vis']);
 const seen=[];
 let mode='rank';
 registerMemoryRanker(signals=>{
  seen.push(signals);
  if(mode==='fail')throw Error('unavailable');
  if(mode==='invalid')return {id:'fake',outcome:'injected'};
  return signals.sameChat?1:2;
 });
 assert.deepEqual(run().map(i=>i.id),['away-vis','near-vis']);
 assert.equal(seen.length,2);
 for(const signals of seen){
  assert.deepEqual(Object.keys(signals).sort(),['ageDays','hits','purpose','sameChat']);
  assert.equal(signals.purpose,'search');
  assert.deepEqual(signals.hits,[{length:10,title:false,request:false,outcome:true,traces:false,people:false}]);
 }
 for(mode of ['fail','invalid']) assert.deepEqual(run(),baseline);
});

test('guest history needs a caller identity, including lookups by prefix',()=>{
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('guest','Guest','guest',?)").run(now());
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES('guest-one','guest','WheelHouse','WheelHouse','complete','qa',?,'guest-only',?,?)")
  .run(JSON.stringify({cli:true,cliUser:'visitor'}),now(),now());
 recordEpisode('guest-one');
 const guest=cliUser=>({task:task({cli:true,cliUser},'guest')});
 for(const who of ['other',undefined]){
  assert.equal(recall(guest(who),{query:'WheelHouse'}).count,0);
  assert.throws(()=>recall(guest(who),{id:'guest-one'}),{statusCode:404});
 }
 assert.equal(recall(guest('visitor'),{id:'guest-one'}).answer,'guest-only');
});
