import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-team-threads-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode:'team',owner:{name:'Owner'},agent:{name:'Agent'}});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode:0o600});
const {db, hash, now} = await import('../core/store.ts');
const {startSession, authenticated} = await import('../core/api/auth.ts');
const {tasksRoutes} = await import('../core/api/tasks.ts');
const {chatRoutes} = await import('../core/api/chat.ts');
const {lifecycleRoutes} = await import('../core/broker/routes/lifecycle.ts');
const {knowledgeRoutes} = await import('../core/broker/routes/knowledge.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const {taskAuthority} = await import('../core/access/authority.ts');
const {buildPrompt} = await import('../core/conversation/conversation.ts');

const app = Fastify();
await app.register(cookie);
app.addHook('onRequest', async (req,reply) => {
 if (req.url.startsWith('/api/') && !authenticated(req)) return reply.code(401).send({});
});
tasksRoutes(app);
chatRoutes(app);
lifecycleRoutes(app);
knowledgeRoutes(app);
const accounts = {};
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('lab','Lab','company',?)").run(now());
for (const id of ['owner','alice','bob','reader','outsider']) {
 db.prepare('INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)')
  .run(id,'User '+id,id === 'owner' ? 'owner' : 'member',now(),now());
 if (id !== 'outsider') db.prepare("INSERT INTO space_members VALUES('lab',?,?,?)")
  .run(id,id === 'reader' ? 'viewer' : 'member',now());
 startSession({setCookie(name,value) {accounts[id] = {[name]:value};}}, id);
}
after(async () => {
 await app.close();
 await new Promise(resolve => setImmediate(resolve));
 db.close();
 rmSync(tmp,{recursive:true,force:true});
});

async function send(user,url,method='GET',payload,status=200) {
 const response = await app.inject({url,method,payload,cookies:accounts[user]});
 assert.equal(response.statusCode,status,user + ' ' + method + ' ' + url);
 return response.headers['content-type']?.includes('json') ? response.json() : response.body;
}
const list = '/api/chat/threads';
const task = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const startWorker = id => {
 assert.equal(db.prepare("UPDATE tasks SET status='running' WHERE id=? AND status='queued'").run(id).changes,1);
 const token = randomBytes(20).toString('hex');
 db.prepare("INSERT INTO worker_tokens VALUES(?,?,'lab',?)").run(hash(token),id,Date.now()+60000);
 return (url,payload) => app.inject({method:'POST',url,payload,headers:{authorization:'Bearer '+token}});
};

test('space members collaborate with independent grants, attachments and shared replies', () => quiescent(async () => {
 const shared = {spaceId:'lab',shared:true};
 const personal = await send('alice',list,'POST',{spaceId:'lab'});
 await send('alice',list+'/'+personal.id,'PATCH',{shared:true},409);
 const privateTurn = await send('alice',list+'/'+personal.id+'/messages','POST',{text:'private body'});
 await send('owner',list,'POST',{...shared,spaceId:'private'},403);
 await send('reader',list,'POST',shared,403);
 const thread = await send('alice',list,'POST',shared);
 const path = list+'/'+thread.id;
 const url = path+'/messages';
 await send('bob',path,'PATCH',{title:'Rename'},403);
 await send('bob',path,'DELETE',undefined,403);
 await send('reader',url,'POST',{text:'write'},403);
 await send('outsider',url,'GET',undefined,403);
 await send('outsider',path+'/stream','GET',undefined,403);
 const first = await send('alice',url,'POST',{text:'launch plan',userId:'owner',
  images:[{mime:'image/png',dataUrl:'data:image/png;base64,MTIz'}]});
 assert.equal(first.awaitingApproval,true);
 assert.equal(await send('bob',first.images[0].url),'123');
 await send('outsider',first.images[0].url,'GET',undefined,403);
 await send('bob','/api/tasks/'+first.taskId,'GET',undefined,403);
 await send('bob','/api/tasks/'+first.taskId+'/cancel','POST',{},403);
 const view = (await send('reader',list)).threads;
 assert.equal(view.length,1);
 assert.equal(view[0].canWrite,false);
 assert.equal(view[0].pendingApprovals,1);
 assert.equal(view[0].preview,'launch plan');
 assert.equal(view[0].userId,'alice');
 assert.equal((await send('bob',list)).threads[0].canWrite,true);
 await send('owner','/api/tasks/'+first.taskId+'/approve','POST',{});
 const run = startWorker(first.taskId);
 assert.equal(taskAuthority(task(first.taskId)),'delegated');
 assert.equal((await run('/task-history',{taskId:privateTurn.taskId})).statusCode,403);
 assert.deepEqual((await run('/company-context',{section:'tasks'})).json(),[]);
 await run('/checkpoint',{kind:'progress',text:'private progress'});
 db.prepare("INSERT INTO outbox(id,task_id,origin,body,kind,created) VALUES('a',?,'{}','private approval','approval',?)").run(first.taskId,now());
 assert.equal((await run('/result',{text:'ready for launch'})).statusCode,200);
 assert.equal(db.prepare('SELECT 1 FROM episodes WHERE task_id=?').get(first.taskId),undefined);
 const second = await send('bob',url,'POST',{text:'check status'});
 const owner = await send('owner',url,'POST',{text:'published update'});
 assert.equal(owner.awaitingApproval,false);
 assert.equal(taskAuthority(task(owner.taskId)),'delegated');
 assert.equal(new Set([first.sessionKey,second.sessionKey,owner.sessionKey]).size,3);
 const context = buildPrompt(task(owner.taskId));
 assert.match(context,/ready for launch/);
 assert.match(context,/User alice/);
 assert.doesNotMatch(context,/private|check status/);
 const runOwner = startWorker(owner.taskId);
 await runOwner('/result',{text:'confidential reply'});
 db.prepare("UPDATE tasks SET taint='[\"private\"]',error='private error' WHERE id=?").run(owner.taskId);
 const history = await send('bob',url);
 assert.deepEqual(history.messages.map(m => m.userId),['alice','bob','owner']);
 assert.equal(history.messages[0].assistantText,'ready for launch');
 assert.equal(history.messages[2].assistantText,'');
 assert.doesNotMatch(JSON.stringify(history),/private|confidential/);
 assert.doesNotMatch(JSON.stringify(await send('reader',list)),/confidential/);
 const next = await send('owner',url,'POST',{text:'next'});
 assert.doesNotMatch(buildPrompt(task(next.taskId)),/confidential/);
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.answeredByOwner',1) WHERE id=?").run(first.taskId);
 assert.doesNotMatch(JSON.stringify(await send('bob',url)),/ready for launch/);
 const reset = await send('alice',url,'POST',{text:'restart',newSession:true});
 assert.doesNotMatch(buildPrompt(task(reset.taskId)),/launch plan|published update/);
 await send('owner','/api/tasks/'+second.taskId+'/approve','POST',{});
 const runBob = startWorker(second.taskId);
 db.prepare("DELETE FROM space_members WHERE user_id='bob'").run();
 assert.equal((await runBob('/result',{text:'revoked'})).statusCode,403);
 await send('bob',url,'GET',undefined,403);
 assert.deepEqual((await send('bob',list)).threads,[]);
}));

test('localized chat titles and scoped reply preferences survive a language switch', () => quiescent(async () => {
 const {webChat,actorForUserId} = await import('../core/sdk.ts');
 const {withLocale,replyLocaleForTask} = await import('../core/i18n/server.ts');
 const alice = actorForUserId('alice');
 const owner = actorForUserId('owner');
 const thread = withLocale('en',() => webChat.createThread(alice,{spaceId:'lab',shared:true}));
 const path = list+'/'+thread.id;
 const find = locale => withLocale(locale,() => webChat.listThreads(alice).threads.find(t => t.id === thread.id));
 assert.equal(thread.title,'New chat');
 assert.equal(find('zh-CN').title,'新对话');
 assert.equal(find('en').preview,'No messages yet');
 assert.equal(find('en').replyLocale,null);
 await send('reader',path,'PATCH',{replyLocale:'en'},403);
 await send('owner',list+'/main','PATCH',{replyLocale:'en'},400);
 const patch = await send('alice',path,'PATCH',{title:'新对话',replyLocale:'zh-CN'});
 assert.equal(patch.replyLocale,'zh-CN');
 assert.equal(find('en').title,'新对话');
 assert.equal(find('en').replyLocale,'zh-CN');
 const sent = await withLocale('en',() => webChat.sendMessage(alice,thread.id,{text:'中文原文'}));
 assert.equal(find('en').title,'新对话');
 assert.equal(find('en').preview,'中文原文');
 assert.equal(replyLocaleForTask(task(sent.taskId)),'zh-CN');
 assert.equal(webChat.updateThread(alice,thread.id,{pinned:true}).replyLocale,'zh-CN');
 assert.throws(() => webChat.updateThread(alice,thread.id,{replyLocale:'fr'}));
 assert.equal(webChat.updateThread(owner,thread.id,{replyLocale:null}).replyLocale,null);
 const next = await webChat.sendMessage(alice,thread.id,{text:'Second'});
 assert.equal(JSON.parse(task(next.taskId).origin).replyLocale,null);
 assert.equal(replyLocaleForTask(task(sent.taskId)),'zh-CN');
 webChat.deleteThread(alice,thread.id);

 const own = webChat.createThread(owner,{spaceId:'lab'});
 webChat.updateThread(owner,own.id,{replyLocale:'en'});
 const first = await webChat.sendMessage(owner,own.id,{text:'First'});
 webChat.updateThread(owner,own.id,{replyLocale:'zh-CN'});
 const second = await webChat.sendMessage(owner,own.id,{text:'Second'});
 assert.notEqual(first.taskId,second.taskId);
 assert.equal(replyLocaleForTask(task(first.taskId)),'en');
 assert.equal(replyLocaleForTask(task(second.taskId)),'zh-CN');
 webChat.deleteThread(owner,own.id);
 const {resetWebDebounceForTests} = await import('../core/api/chat-coalesce.ts');
 resetWebDebounceForTests();
 // Let scheduled dispatch callbacks drain while the fixture is quiescent.
 await new Promise(resolve => setImmediate(resolve));
}));

test('SDK and HTTP use the same thread data and recheck stale or narrowed actors', () => quiescent(async () => {
 const {webChat,actorForUserId} = await import('../core/sdk.ts');
 const alice = actorForUserId('alice');
 const owner = actorForUserId('owner');
 const thread = webChat.createThread(alice,{spaceId:'lab',shared:true,title:'SDK'});
 const path = list+'/'+thread.id;
 webChat.updateThread(alice,thread.id,{pinned:true});
 assert.equal((await send('reader',list)).threads[0].id,thread.id);
 const delivery = await webChat.sendMessage(alice,thread.id,{text:'SDK message'});
 assert.equal(delivery.awaitingApproval,true);
 assert.equal((await send('reader',path+'/messages')).messages[0].taskId,delivery.taskId);
 assert.equal(webChat.messages(owner,thread.id).messages[0].senderName,'User alice');
 assert.equal(webChat.listThreads(owner).threads.find(t => t.id === thread.id).pinned,true);
 assert.throws(() => webChat.messages({...owner,spaces:['private']},thread.id),{statusCode:403});
 db.prepare("DELETE FROM space_members WHERE user_id='alice'").run();
 assert.throws(() => webChat.messages(alice,thread.id),{statusCode:403});
 webChat.deleteThread(owner,thread.id);
 await send('reader',path+'/messages','GET',undefined,404);
}));
