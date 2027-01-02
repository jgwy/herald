// Exercise real sessions, broker worker tokens and callback routing with a local provider.
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as next} from 'node:timers/promises';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'authorization-'));
process.env.HERALD_DATA = join(dir,'data');
process.env.HERALD_KEY = join(dir,'key');
process.env.HERALD_PROFILE = JSON.stringify({mode:'team',extensions:[],owner:{name:'Owner'},agent:{name:'Agent'}});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db, hash, now, defineExtension, actorForUserId, taskAuthority, webChat, saveTeamPolicy, taskAuthorization} = await import('../core/sdk.ts');
const {startSession,authenticated} = await import('../core/api/auth.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {worker} = await import('../core/broker/context.ts');
const {installBrokerHooks} = await import('../core/broker/runtime.ts');
const {mountBrokerRoutes,mountRoutes,extensions} = await import('../core/extensions.ts');
const {patrol,pickNext,quiescent,running} = await import('../core/tasks/scheduler.ts');

db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('lab','Lab','company',?)").run(now());
const sessions = {};
for (const id of ['alice','bob']) {
 db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,'member',?,?)").run(id,id,now(),now());
 db.prepare("INSERT INTO space_members VALUES('lab',?,'member',?)").run(id,now());
 startSession({setCookie(name,value){sessions[id] = {[name]:value};}},id);
}
const owner = actorForUserId('owner');
const alice = actorForUserId('alice');
const policy = {web:'delegated',chat:'members',memberConfig:false};
saveTeamPolicy(owner,'lab',policy);
const app = Fastify();
installBrokerHooks(app);
await app.register(cookie);
app.addHook('onRequest',async (req,reply) => {
 if (req.url.startsWith('/api/') && !authenticated(req)) return reply.code(401).send({});
});
const provider = 'drive.files';
let handoff;
extensions.push(defineExtension({
 name:'drive',
 brokerRoutes(app,ctx) {
  app.post('/connect',async req => {
   handoff = taskAuthorization.wait(ctx.worker(req),provider);
   return {pending:true, internal:'private handoff detail'};
  });
 },
 routes(app) {
  app.post('/api/drive/callback',async req => {
   // The fixture provider binds the signed-in subject to its single test account.
   if (req.actor.userId !== 'alice') return {denied:true};
   return taskAuthorization.resume(req.actor,provider,req.body.state);
  });
 },
}));
mountBrokerRoutes(app,{worker});
mountRoutes(app);
tasksRoutes(app);
lifecycleRoutes(app);
after(async()=>{
 await app.close();
 extensions.pop();
 db.close();
 rmSync(dir,{recursive:true,force:true});
});

const row = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const callback = state => app.inject({method:'POST',url:'/api/drive/callback',cookies:sessions.alice,payload:{state}});
function launch(id) {
 const token=randomBytes(32).toString('hex');
 const changed=db.prepare("UPDATE tasks SET status='running', attempts=attempts+1 WHERE id=? AND status='queued'").run(id);
 assert.equal(changed.changes,1);
 db.prepare("INSERT INTO worker_tokens VALUES(?,?,'lab',?)").run(hash(token),id,Date.now()+60_000);
 return {headers:{authorization:'Bearer '+token},url:'/connect',method:'POST'};
}
async function pending() {
 const thread=webChat.createThread(alice,{spaceId:'lab',title:'Drive',shared:true});
 const {taskId:id}=await webChat.sendMessage(alice,thread.id,{text:'Read my file'});
 const req=launch(id);
 const initial=row(id);
 const response=await app.inject(req);
 assert.equal(response.statusCode,200,response.body);
 assert.deepEqual(response.json(),{pending:true});
 assert.equal(row(id).status,'blocked');
 assert.equal(handoff.taskId,id);
 assert.equal(handoff.userId,'alice');
 assert.equal(handoff.spaceId,'lab');
 assert.equal(handoff.attempt,initial.attempts);
 assert.equal((await app.inject({...req,url:'/result',payload:{text:'late'}})).statusCode,401);
 const events=db.prepare('SELECT message FROM events WHERE task_id=?').all(id);
 const stored=db.prepare('SELECT * FROM private_task_authorizations WHERE task_id=?').get(id);
 assert.ok(!JSON.stringify([row(id),events,stored]).includes(handoff.state));
 return {id,initial,state:handoff.state};
}

test('a callback wakes only its task once and a draining worker cannot overlap a new attempt',()=>quiescent(async()=>{
 const {id,initial,state}=await pending();
 assert.throws(()=>taskAuthorization.resume(actorForUserId('bob'),provider,state),{statusCode:409});
 assert.throws(()=>taskAuthorization.resume(alice,'other',state),{statusCode:409});
 assert.throws(()=>taskAuthorization.resume({...alice,spaces:[]},provider,state),{statusCode:403});
 assert.equal(row(id).status,'blocked');
 running.set(id,{taskId:id,sessionKey:initial.session_key});
 try {
  const responses=await Promise.all([callback(state),callback(state)]);
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[200,409]);
  assert.equal(pickNext(new Set()),null);
 } finally {running.delete(id);}
 assert.equal(pickNext(new Set()).id,id);
 const resumed=row(id);
 assert.equal(resumed.status,'queued');
 assert.equal(taskAuthority(resumed),'delegated');
 for(const key of ['space_id','session_key','prompt','origin','approved','mode','attempts'])assert.equal(resumed[key],initial[key]);
 assert.equal(db.prepare('SELECT count(*) n FROM private_task_authorizations').get().n,0);
 const second=launch(id);
 assert.equal((await app.inject({...second,url:'/result',payload:{text:'done'}})).statusCode,200);
 assert.equal(row(id).status,'complete');
 assert.equal((await callback(state)).statusCode,409);
 await next();
}));

test('new permissions, cancellations, altered attempts and unresolved writes prevent resumption',()=>quiescent(async()=>{
 const {id,state}=await pending();
 saveTeamPolicy(owner,'lab',{...policy,web:'review'});
 assert.equal((await callback(state)).statusCode,403);
 saveTeamPolicy(owner,'lab',policy);
 db.prepare("UPDATE space_members SET role='viewer' WHERE user_id='alice'").run();
 assert.equal((await callback(state)).statusCode,403);
 db.prepare("UPDATE space_members SET role='member' WHERE user_id='alice'").run();
 db.prepare("INSERT INTO operations(id,task_id,tool,status,created) VALUES('op',?,'files','unknown',?)").run(id,now());
 assert.equal((await callback(state)).statusCode,409);
 db.prepare("DELETE FROM operations WHERE id='op'").run();
 assert.equal((await app.inject({method:'POST',url:'/api/tasks/'+id+'/cancel',cookies:sessions.alice})).statusCode,200);
 assert.equal((await callback(state)).statusCode,409);
 assert.equal(row(id).status,'cancelled');
 const other=await pending();
 db.prepare("UPDATE tasks SET attempts=attempts+1 WHERE id=?").run(other.id);
 assert.equal((await callback(other.state)).statusCode,409);
 assert.equal(row(other.id).status,'blocked');
 const stale=await pending();
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.userId','bob') WHERE id=?").run(stale.id);
 assert.equal((await callback(stale.state)).statusCode,409);
 await next();
}));

test('a bound chat requester cannot resume after unlinking or interrupt an unfinished write',()=>quiescent(async()=>{
 const {bindChannelMember,unbindChannelMember,saveCredential,taskCreate}=await import('../core/sdk.ts');
 const chat={platform:'chat',appId:'team',senderId:'fixture'};
 saveCredential('lab',chat.platform,{enabled:true,appId:chat.appId,ownerId:'owner'});
 bindChannelMember(owner,chat,'alice');
 const origin={...chat,chatId:'room',configSpace:'lab',senderType:'user',teamUserId:'alice',teamAdmission:'delegated',delegated:true};
 const id=await taskCreate('lab','Files','Read file','work',origin,true);
 const req=launch(id);
 db.prepare("INSERT INTO operations(id,task_id,tool,status,created) VALUES('unfinished',?,'files','pending',?)").run(id,now());
 assert.equal((await app.inject(req)).statusCode,409);
 assert.equal(row(id).status,'running');
 db.prepare("UPDATE operations SET status='done' WHERE id='unfinished'").run();
 assert.equal((await app.inject(req)).statusCode,200);
 unbindChannelMember(owner,chat,'alice');
 assert.equal((await callback(handoff.state)).statusCode,403);
 assert.equal(row(id).status,'blocked');
 db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(id);
 await next();
}));

test('a refusal is final and cannot become a successful callback',()=>quiescent(async()=>{
 const {id,state}=await pending();
 assert.deepEqual(taskAuthorization.decline(alice,provider,state),{taskId:id});
 assert.equal((await callback(state)).statusCode,409);
 assert.equal(row(id).status,'blocked');
 assert.match(row(id).error,/拒绝/);
 await next();
}));

test('expiry is enforced on callback before the periodic sweep, and stays blocked afterwards',()=>quiescent(async()=>{
 const {id,state}=await pending();
 db.prepare('UPDATE private_task_authorizations SET expires=0 WHERE task_id=?').run(id);
 assert.equal((await callback(state)).statusCode,409);
 await patrol();
 assert.equal(row(id).status,'blocked');
 assert.match(row(id).error,/过期/);
 assert.equal(db.prepare('SELECT count(*) n FROM private_task_authorizations').get().n,0);
 await next();
}));

test('a new service process consumes a durable handoff without a second authorization',()=>quiescent(async()=>{
 const {id,state}=await pending();
 execFileSync(process.execPath,['--input-type=module','-e',`
  import {readFileSync} from 'node:fs';
  import {db,taskAuthorization,actorForUserId} from './core/sdk.ts';
  import {quiescent} from './core/tasks/scheduler.ts';
  await quiescent(async()=>{
   taskAuthorization.resume(actorForUserId('alice'),'drive.files',readFileSync(0,'utf8'));
   await new Promise(resolve=>setImmediate(resolve));
  });
  db.close();
 `],{input:state});
 assert.equal(row(id).status,'queued');
 assert.equal((await callback(state)).statusCode,409);
 db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(id);
 await next();
}));
