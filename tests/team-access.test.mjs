import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-team-access-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode: 'team', owner: {name: 'Owner'}, agent: {name: 'Agent'}});
writeFileSync(process.env.HERALD_KEY, randomBytes(32));

const {db, hash, now} = await import('../core/store.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {toolsRoutes} = await import('../core/broker/routes/tools.ts');
const {authenticated, startSession} = await import('../core/api/auth.ts');
const {stateRoutes} = await import('../core/api/state.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
const {chatRoutes} = await import('../core/api/chat.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const {ownerApproved} = await import('../core/access/who.ts');
const {taskAuthority} = await import('../core/access/authority.ts');
const app = Fastify();
await app.register(cookie);
app.addHook('onRequest', async (req, reply) => {
 if (!authenticated(req)) return reply.code(401).send({error: 'missing session'});
});
stateRoutes(app);
tasksRoutes(app);
chatRoutes(app);

const accounts = new Map();
for (const id of ['alpha', 'beta']) {
 db.prepare("INSERT INTO spaces(id,name,kind,created,platform,position) VALUES(?,?,'company',?,'',10)").run(id, id, now());
}
for (const [id, role] of Object.entries({owner: 'owner', admin: 'admin', alice: 'member', bob: 'member', viewer: 'member', guest: 'guest', none: 'member'})) {
 db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)").run(id,id,role,now(),now());
 if (!['owner','admin','none'].includes(id)) {
  for (const space of ['alpha','private']) {
   db.prepare('INSERT INTO space_members(space_id,user_id,role,created) VALUES(?,?,?,?)')
    .run(space,id,id === 'viewer' ? 'viewer' : role,now());
  }
 }
 startSession({setCookie(name, value) {accounts.set(id, {[name]: value});}}, id);
}

async function send(user, url, status = 200, method = 'GET', payload) {
 const response = await app.inject({method, url, cookies: accounts.get(user), payload});
 assert.equal(response.statusCode, status, user + ' ' + method + ' ' + url + ': ' + response.statusCode);
 return response.json();
}
const task = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
function seed(id, space, origin) {
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,?,'complete','work',?,?,?)")
  .run(id,space,id,id,JSON.stringify(origin),now(),now());
 db.prepare("INSERT INTO events(space_id,task_id,kind,message,created) VALUES(?,?,'task',?,?)").run(space,id,id,now());
}

after(async () => {
 await app.close();
 db.close();
 rmSync(tmp, {recursive: true, force: true});
});

test('only the owner can grant approval, resuming never mints or refreshes a grant', () => quiescent(async () => {
 const request = {spaceId:'alpha',title:'Operations',prompt:'Summarize'};
 for (const id of ['viewer','guest','none']) await send(id, '/api/tasks', 403, 'POST', request);
 const {id} = await send('alice','/api/tasks',200,'POST',request);
 const path = '/api/tasks/' + id;
 assert.equal(task(id).status,'awaiting_approval');
 for (const user of ['alice','admin','bob','guest','viewer']) {
  await send(user, path + '/approve',403,'POST');
  await send(user, path + '/resume',403,'POST');
 }
 await send('alice',path + '/pause',409,'POST');
 assert.equal(task(id).approved,null);
 // A request paused by an older release must still wait for explicit approval.
 db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(id);
 await send('alice',path + '/resume',403,'POST');
 await send('admin',path + '/resume',403,'POST');
 await send('owner',path + '/approve',200,'POST');
 const approved = task(id);
 assert.equal(approved.status,'queued');
 assert.ok(ownerApproved(approved));
 assert.equal(JSON.parse(approved.origin).approvedBy,'owner');
 await send('alice',path + '/pause',200,'POST');
 await send('alice',path + '/resume',200,'POST');
 assert.equal(task(id).approved,approved.approved);
 assert.equal(task(id).origin,approved.origin);
 await send('alice',path + '/cancel',200,'POST');
}));

test('worker questions carry answers back without granting new permissions', async t => {
 const broker = Fastify();
 lifecycleRoutes(broker);
 toolsRoutes(broker);
 t.after(() => broker.close());
 const id = 'delegated-question';
 seed(id, 'alpha', {platform: 'chat', chatId: 'group', senderId: 'alice', delegated: true});
 const grantedAt = now();
 db.prepare("UPDATE tasks SET status='running',approved=? WHERE id=?").run(grantedAt,id);
 const token = randomBytes(32).toString('hex');
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(token),id,'alpha',Date.now()+60000);
 const call = (url,payload) => broker.inject({
  method:payload ? 'POST' : 'GET',url,payload,headers:{authorization:'Bearer '+token},
 });
 for (const answer of ['先不要执行', '用周一那版', '可以']) {
  const question = await call('/question',{question:'使用哪一版？'});
  assert.equal(question.statusCode,200);
  const ref = question.json().id;
  await send('owner','/api/questions/'+ref.slice(0,8)+'/answer',404,'POST',{answer});
  const url = '/api/questions/'+ref+'/answer';
  await send('owner',url,200,'POST',{answer});
  await send('owner',url,409,'POST',{answer:'another'});
  assert.equal((await call('/question/'+ref)).json().answer,answer);
  const row = task(id);
  assert.equal(row.approved,grantedAt);
  assert.equal(taskAuthority(row),'delegated');
  assert.equal(ownerApproved(row),false);
  assert.equal(JSON.parse(row.origin).delegated,true);
  assert.equal(JSON.parse(row.origin).answeredByOwner,true);
  assert.equal((await call('/owner-config',{action:'secret',op:'list'})).statusCode,403);
 }
 await quiescent(async () => {
  const request = await call('/request',{title:'Separate work',prompt:'Please approve'});
  assert.equal(request.statusCode,200);
  const child = request.json().id;
  assert.equal(task(child).status,'awaiting_approval');
  await send('owner','/api/tasks/'+child+'/approve',200,'POST');
  assert.equal(ownerApproved(task(child)),true);
  assert.equal(taskAuthority(task(child)),'approved');
  assert.equal(JSON.parse(task(child).origin).approvedBy,'owner');
  assert.equal(JSON.parse(task(child).origin).delegated,false);
  db.prepare("INSERT INTO questions VALUES ('approved-question',?,'format?',NULL,?)").run(child,now());
  await send('owner','/api/questions/approved-question/answer',200,'POST',{answer:'CSV'});
  assert.equal(taskAuthority(task(child)),'approved');
  assert.equal(ownerApproved(task(id)),false);
  await send('owner','/api/tasks/'+child+'/cancel',200,'POST');
 });
});

test('owner feed and private task data stay out of other roles, including lists, timelines and questions', async () => {
 seed('owner-dm','alpha',{platform:'feishu',chatId:'dm',isPrivate:true,isOwner:true});
 seed('main-turn','private',{platform:'dashboard',webThread:'main',userId:'owner',isOwner:true});
 seed('other-team','beta',{platform:'feishu',chatId:'room'});
 seed('group-turn','alpha',{platform:'feishu',chatId:'room'});
 seed('own-turn','alpha',{platform:'web',userId:'alice'});
 seed('bob-turn','alpha',{platform:'web',userId:'bob'});
 db.prepare("INSERT INTO questions VALUES ('q','own-turn','owner-only',NULL,?)").run(now());
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,kind,created) VALUES('notice','own-turn',?,'private-note','ask',?)")
  .run(JSON.stringify({ownerDM:true}), now());
 for (const id of ['admin','alice','viewer','guest','none']) {
  const threads = await send(id, '/api/chat/threads');
  assert.ok(!threads.threads.some(t => t.id === 'main'));
  await send(id,'/api/chat/threads/main/messages',403);
  await send(id,'/api/chat/threads/main/stream',403);
  await send(id,'/api/chat/threads/main/messages',403,'POST',{text:'new'});
  await send(id,'/api/tasks/main-turn',403);
  await send(id,'/api/tasks/owner-dm/timeline',403);
  await send(id,'/api/questions/q/answer',403,'POST',{answer:'no'});
  const state = await send(id,'/api/state');
  assert.deepEqual(state.questions,[]);
  assert.ok(!state.tasks.some(t => ['main-turn','owner-dm'].includes(t.id)));
  assert.ok(!state.events.some(e => ['main-turn','owner-dm'].includes(e.task_id)));
 }
 // Prime the ranking cache as owner, then request exactly the same time range as an admin.
 db.prepare('UPDATE tasks SET usage=? WHERE id IN (?,?)')
  .run(JSON.stringify({total:{output_tokens:50}}),'owner-dm','group-turn');
 const ranking = '/api/usage/scenes?days=7';
 assert.deepEqual((await send('owner',ranking)).top.map(t => t.id).sort(), ['group-turn','owner-dm']);
 assert.deepEqual((await send('admin',ranking)).top.map(t => t.id), ['group-turn']);
 await send('alice',ranking,403);
 const alice = await send('alice','/api/state');
 assert.ok(alice.tasks.some(t => t.id === 'group-turn'));
 assert.ok(!alice.tasks.some(t => ['other-team','bob-turn'].includes(t.id)));
 assert.deepEqual((await send('none','/api/state')).tasks,[]);
 await send('alice','/api/tasks/bob-turn',403);
 await send('alice','/api/tasks/other-team/timeline',403);
 assert.deepEqual((await send('alice','/api/tasks/own-turn')).questions,[]);
 assert.deepEqual((await send('alice','/api/tasks/own-turn/timeline')).outbox,[]);
 const main = await send('owner','/api/chat/threads/main/messages');
 assert.ok(main.messages.some(m => m.taskId === 'owner-dm'));
 assert.ok(main.messages.some(m => m.assistantText === 'private-note'));
 await send('owner','/api/questions/q/answer',200,'POST',{answer:'ok'});
 assert.equal((await send('owner','/api/tasks/own-turn')).questions[0].answer,'ok');
});

test('side thread summaries and history are scoped to the immutable space and author', async () => {
 const {id} = await send('alice','/api/chat/threads',200,'POST',{spaceId:'alpha',title:'Alice'});
 const path = '/api/chat/threads/' + id;
 const {taskId} = await send('alice',path + '/messages',200,'POST',{text:'first'});
 const origin = {platform:'web',userId:'alice',webThread:id};
 seed('wrong-author','alpha',{...origin,userId:'bob'});
 seed('wrong-space','beta',origin);
 await send('alice',path,409,'PATCH',{spaceId:'private'});
 await send('alice',path + '/messages',409,'POST',{spaceId:'private',text:'other'});
 for (const id of ['bob','admin','guest']) {
  await send(id,path + '/messages',403);
  await send(id,path + '/stream',403);
  await send(id,'/api/tasks/' + taskId,403);
 }
 await send('owner',path + '/messages',403,'POST',{text:'impersonate'});
 const items = (await send('alice','/api/chat/threads')).threads;
 assert.equal(items.length,1);
 assert.equal(items[0].preview,'first');
 assert.equal(items[0].pendingApprovals,1);
 assert.equal(items[0].canWrite,true);
 const history = await send('alice',path + '/messages');
 assert.deepEqual(history.messages.map(m => m.id),[taskId]);
 db.prepare("UPDATE space_members SET role='viewer' WHERE user_id='alice' AND space_id='alpha'").run();
 assert.equal((await send('alice','/api/chat/threads')).threads[0].canWrite,false);
 await send('alice',path + '/messages',403,'POST',{text:'edit'});
 await send('alice',path,403,'DELETE');
 db.prepare("DELETE FROM space_members WHERE user_id='alice' AND space_id='alpha'").run();
 await send('alice',path + '/messages',403);
 assert.deepEqual((await send('alice','/api/chat/threads')).threads,[]);
});

test('both Web request paths notify the owner once without sending private chat content',async()=>{
 const {setSetting,saveCredential}=await import('../core/store.ts');
 setSetting('supervisor',{kind:'chat',spaceId:'private',appId:'test-app'});
 saveCredential('private','chat',{appId:'test-app',ownerId:'owner',privateChatId:'dm',enabled:true});
 const created=await send('bob','/api/tasks',200,'POST',{spaceId:'alpha',title:'Report',prompt:'private body'});
 const thread=await send('bob','/api/chat/threads',200,'POST',{spaceId:'alpha'});
 const chat=await send('bob','/api/chat/threads/'+thread.id+'/messages',200,'POST',{text:'private body'});
 for (const [id,waiting] of [[created.id,created.awaitingApproval],[chat.taskId,chat.awaitingApproval]]) {
  assert.equal(waiting,true);
  const notices=db.prepare("SELECT origin,body,ref FROM outbox WHERE kind='approval' AND task_id=?").all(id);
  assert.equal(notices.length,1);
  assert.equal(notices[0].ref,id);
  const recipient=JSON.parse(notices[0].origin);
  assert.equal(recipient.isPrivate,true);
  assert.equal(recipient.privateOnly,true);
  assert.equal(recipient.chatId,'dm');
  assert.equal(recipient.senderId,'owner');
  assert.doesNotMatch(notices[0].body,/private body/);
 }
});

test('worker questions to the owner never append the private first line of a member Web thread',async t=>{
 const {setSetting,saveCredential}=await import('../core/store.ts');
 const {messagesRoutes}=await import('../core/broker/routes/messages.ts');
 const broker=Fastify();
 lifecycleRoutes(broker);
 messagesRoutes(broker);
 t.after(()=>broker.close());
 setSetting('supervisor',{kind:'chat',spaceId:'private',appId:'test-app'});
 saveCredential('private','chat',{appId:'test-app',ownerId:'owner',privateChatId:'dm',enabled:true});
 const id='private-web-question';
 seed(id,'alpha',{platform:'web',userId:'bob',webThread:'personal',isOwner:false,ownerApproved:true,approvedBy:'owner'});
 db.prepare("UPDATE tasks SET title='private first line',status='running',approved=? WHERE id=?").run(now(),id);
 const token=randomBytes(32).toString('hex');
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(token),id,'alpha',Date.now()+60000);
 const question='Select a date';
 for(const [url,payload] of [['/question',{question}],['/send',{to:'owner',question:true,text:question}]]){
  const res=await broker.inject({method:'POST',url,payload,headers:{authorization:'Bearer '+token}});
  assert.equal(res.statusCode,200,res.body);
 }
 const rows=db.prepare("SELECT body FROM outbox WHERE task_id=? AND kind IN ('ask','question')").all(id);
 assert.equal(rows.length,2);
 for(const row of rows){
  assert.match(row.body,/Select a date/);
  assert.doesNotMatch(row.body,/private first line/);
  assert.match(row.body,/Web conversation|网页对话/);
 }
});
