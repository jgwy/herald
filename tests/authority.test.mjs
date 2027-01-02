import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';
import {setImmediate as idle} from 'node:timers/promises';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(),'authority-'));
process.env.HERALD_KEY = join(dir,'key');
process.env.HERALD_DATA = dir;
process.env.HERALD_PROFILE = JSON.stringify({
 agent:{name:'Helper'},owner:{name:'Owner'},network:{ownerWrite:true},extensions:[],
});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,hash} = await import('../core/store.ts');
const {requestSource,taskAuthority,authorizedWork,ownerReleased,ownerSpoke,ownerApproved,can} = await import('../core/access/index.ts');
const {effectiveTask,answeredOrigin} = await import('../core/access/authority.ts');
const {ownerWriteEligible} = await import('../core/container/egress.ts');
const {taskRole} = await import('../core/conversation/conversation.ts');
const {receive,flushInbound} = await import('../core/conversation/inbound.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {toolsRoutes} = await import('../core/broker/routes/tools.ts');
const {approveRequest} = await import('../core/conversation/owner-commands.ts');
const {createToolGuard} = await import('../core/mcp/server.mjs');
const {coreTools} = await import('../prompts/tools.mjs');
const broker = Fastify();
lifecycleRoutes(broker);
toolsRoutes(broker);
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('org','Org','company',?)").run(now());
const row = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
function worker(task) {
 const token = randomBytes(32).toString('hex');
 db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(task.id);
 db.prepare("INSERT INTO worker_tokens VALUES(?,?,?,?)").run(hash(token),task.id,task.space_id,Date.now()+60000);
 return (url,payload) => broker.inject({url,method:'POST',payload,headers:{authorization:'Bearer '+token}});
}
after(async () => {
 await broker.close();
 db.close();
 rmSync(dir,{recursive:true,force:true});
});

test('overheard owner mention → strong model → explicit independent request → owner decision', () => quiescent(async () => {
 try {
  const messageId=randomUUID();
  await receive({id:'chat',label:'Chat',appName:'Chat'},'org',{appId:'app',ownerId:'lead'},{
   messageId,chatId:'group',senderId:'lead',senderType:'user',senderName:'Owner',
   text:'We discussed Helper in the last meeting',mentions:[],isPrivate:false,source:'event',created:now(),
  },{self:'bot'});
  await flushInbound();
  const first = row(db.prepare("SELECT task_id FROM chat_messages WHERE message_id=?").get(messageId).task_id);
  assert.equal(taskRole(first,JSON.parse(first.origin),first.session_key),'listen');
  assert.equal((await worker(first)('/result',{text:'[转交]'})).statusCode,200);
  const next=db.prepare("SELECT * FROM tasks WHERE json_extract(origin,'$.escalated')=1").get();
  assert.equal(taskRole(next,JSON.parse(next.origin),next.session_key),'work');
  for (const t of [first,next]) {
   assert.equal(requestSource(t),'overheard');
   assert.equal(taskAuthority(t),'read');
   assert.equal(ownerSpoke(t),false);
   assert.equal(ownerWriteEligible(t),false);
   for (const permission of ['config.change','knowledge.write','tool.write','wake.schedule']) assert.ok(can(t,permission));
  }
  const run=worker(next);
  assert.equal((await run('/owner-config',{action:'list'})).statusCode,403);
  const requested=await run('/request',{title:'one change',prompt:'approved action only'});
  assert.equal(requested.statusCode,200);
  const child=row(requested.json().id);
  assert.equal(child.status,'awaiting_approval');
  assert.equal(JSON.parse(child.origin).requestedFromListen,next.id);
  assert.equal(authorizedWork(child),false);
  approveRequest(child.id,'owner');
  assert.equal(taskAuthority(row(child.id)),'approved');
  assert.equal(ownerSpoke(row(child.id)),false);
  assert.equal(taskAuthority(row(next.id)),'read');
  assert.equal((await run('/result',{text:'NO_REPLY'})).statusCode,200);
  assert.equal(row(next.id).status,'complete');
 } finally { await idle(); }
}));

test('authority is independent of model and executor, including legacy handovers and old answers', () => {
 const make = o => ({mode:'work',approved:now(),space_id:'org',origin:JSON.stringify(o)});
 const direct = make({platform:'chat',senderId:'member',delegated:true});
 const grant = make({platform:'chat',senderId:'member',ownerApproved:true});
 for(const role of ['listen','work','light','cli']) {
  assert.equal(taskAuthority({...direct,role}),'delegated');
  assert.equal(taskAuthority({...grant,role}),'approved');
 }
 const legacy = make({isOwner:true,implicit:false,escalated:true});
 assert.equal(effectiveTask(legacy).mode,'qa');
 const oldAnswer={...make({isOwner:true,ownerApproved:true,answeredByOwner:true}),session_key:'listen-old'};
 assert.equal(requestSource(oldAnswer),'overheard');
 assert.equal(ownerSpoke(oldAnswer),false);
 assert.equal(authorizedWork(oldAnswer),false);
 assert.ok(can({...make({isOwner:true}),mode:'qa'},'config.change'));
 assert.equal(ownerReleased(legacy),false);
 assert.equal(ownerWriteEligible(legacy),false);
 assert.equal(ownerApproved(make({ownerApproved:true,answeredByOwner:true})),false);
 assert.equal(ownerApproved(make(answeredOrigin(grant))),true);
 assert.equal(ownerApproved(make(answeredOrigin(direct))),false);
});

test('MCP base schema excludes deployment-specific arguments, and successful writes / time release the loop guard', () => {
 const props=coreTools().find(t=>t.name==='owner_config').inputSchema.properties;
 assert.equal(props.args,undefined);
 assert.equal(props.mcpArgs.type,'array');
 let ms=0;
 const guard=createToolGuard({now:()=>ms,windowMs:500});
 const input={id:'doc'};
 for(const action of ['remember','bash']) {
  guard.afterOk('knowledge',input);
  guard.afterOk('knowledge',input);
  assert.ok(guard.before('knowledge',input));
  guard.afterOk(action,{});
  assert.equal(guard.before('knowledge',input),null);
 }
 guard.afterError('knowledge',input,'unavailable');
 guard.afterError('knowledge',input,'unavailable');
 assert.equal(guard.before('knowledge',input).isError,true);
 ms+=501;
 assert.equal(guard.before('knowledge',input),null);
});
