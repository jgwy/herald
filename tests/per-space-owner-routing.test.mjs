import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import test, {after} from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'herald-space-routing-'));
process.env.HERALD_DATA = root;
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale: 'zh-CN'});
writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32, 3));

const {db, event, now, saveCredential, setSetting} = await import('../core/store.ts');
const {addChannel} = await import('../core/channel.ts');
const {ownerInboxFor} = await import('../core/broker/inbox.ts');
const {enqueue, notifyOwner} = await import('../core/conversation/collab.ts');
const {createDashboardTask} = await import('../core/api/web-task.ts');

addChannel({id: 'feishu', label: 'Feishu', appName: 'Feishu', ownerDM: true, config: {save: 'bot'}});

db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('co-beta','Beta Team','company',?)").run(now());
db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('co-nobot','No Bot Team','company',?)").run(now());

saveCredential('private', 'feishu', {
 enabled: true, appId: 'cli_supervisor', appSecret: 'sec_sup', ownerId: 'ou_owner_sup', privateChatId: 'oc_sup_dm',
});
saveCredential('co-beta', 'feishu', {
 enabled: true, appId: 'cli_beta_bot', appSecret: 'sec_beta', ownerId: 'ou_owner_beta',
});
setSetting('supervisor', {spaceId: 'private', kind: 'feishu', appId: 'cli_supervisor'});

after(async () => {
 await new Promise(r => setTimeout(r, 30));
 db.close();
 rmSync(root, {recursive: true, force: true});
});

function latestOutbox(kind, taskId = null) {
 const row = taskId
  ? db.prepare('SELECT origin,body,kind FROM outbox WHERE kind=? AND task_id=? ORDER BY rowid DESC LIMIT 1').get(kind, taskId)
  : db.prepare('SELECT origin,body,kind FROM outbox WHERE kind=? ORDER BY rowid DESC LIMIT 1').get(kind);
 return row ? {...row, origin: JSON.parse(row.origin)} : null;
}

test('ownerInboxFor routes per-space tasks (including web/dashboard without configSpace) to that space bot and falls back to supervisor', () => {
 const betaDash = ownerInboxFor({space_id: 'co-beta', origin: JSON.stringify({platform: 'dashboard', isOwner: true})});
 assert.equal(betaDash?.configSpace, 'co-beta');
 assert.equal(betaDash?.appId, 'cli_beta_bot');
 assert.equal(betaDash?.ownerDM, true);

 const noBot = ownerInboxFor({space_id: 'co-nobot', origin: JSON.stringify({platform: 'dashboard', isOwner: true})});
 assert.equal(noBot?.configSpace, 'private');
 assert.equal(noBot?.appId, 'cli_supervisor');

 const priv = ownerInboxFor({space_id: 'private', origin: JSON.stringify({platform: 'dashboard', isOwner: true})});
 assert.equal(priv?.configSpace, 'private');
 assert.equal(priv?.appId, 'cli_supervisor');
});

test('web member approval request in co-beta announces via co-beta bot', async () => {
 const member = {userId: 'u1', role: 'member', isOwner: false, displayName: 'Alice', spaces: ['co-beta']};
 const taskId = await createDashboardTask(member, 'co-beta', '部署测试', '请部署', 'work');
 const notice = latestOutbox('approval', taskId);
 assert.ok(notice);
 assert.equal(notice.origin.configSpace, 'co-beta');
 assert.equal(notice.origin.appId, 'cli_beta_bot');
 assert.equal(notice.origin.openId, 'ou_owner_beta');
});

test('held outbound messages and scoped notifyOwner route through the space bot instead of supervisor', () => {
 const taskId = randomUUID();
 const ts = now();
 const groupOrigin = {platform: 'feishu', configSpace: 'co-beta', appId: 'cli_beta_bot', chatId: 'oc_beta_group', isPrivate: false};
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,attempts)
  VALUES(?,'co-beta','测试外发','测试','running','work',?,?,?,1)`).run(taskId, JSON.stringify(groupOrigin), ts, ts);

 // Trigger outbound secret leak hold -> sendHeldToOwner must use co-beta bot!
 enqueue(groupOrigin, '泄漏 sk-abcdefghijklmnopqrstuvwxyz123456', {taskId, kind: 'result'});
 const heldNotice = latestOutbox('message', taskId);
 assert.ok(heldNotice);
 assert.match(heldNotice.body, /外发检查拦下/);
 assert.equal(heldNotice.origin.configSpace, 'co-beta');
 assert.equal(heldNotice.origin.appId, 'cli_beta_bot');

 // Scoped notifyOwner uses co-beta bot; unscoped uses supervisor.
 notifyOwner('Beta 限流提醒', {space: 'co-beta', platform: 'feishu'});
 const betaNote = latestOutbox('notice');
 assert.equal(betaNote.origin.appId, 'cli_beta_bot');

 notifyOwner('全局提醒');
 const supNote = latestOutbox('notice');
 assert.equal(supNote.origin.appId, 'cli_supervisor');
});

test('handleOwnerAlert routes blocked alerts for dashboard/web tasks in co-beta via co-beta bot', () => {
 const taskId = randomUUID();
 const ts = now();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,attempts)
  VALUES(?,'co-beta','Beta 网页任务','执行','running','work',?,?,?,1)`)
  .run(taskId, JSON.stringify({platform: 'dashboard', isOwner: true}), ts, ts);

 event('blocked', '执行器退出，任务记录已保留', 'co-beta', taskId);
 const alert = latestOutbox('notice', taskId);
 assert.ok(alert);
 assert.equal(alert.origin.configSpace, 'co-beta');
 assert.equal(alert.origin.appId, 'cli_beta_bot');
});


test('an inactive or non-DM source yields to another eligible bot in the same space',()=>{
 addChannel({id:'first',label:'Local',config:{save:'bot'}});
 addChannel({id:'second',label:'DM',config:{save:'bot'},ownerDM:true});
 const space='co-multi';
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,'Multi',now());
 saveCredential(space,'first',{enabled:true,appId:'one',ownerId:'one-user'});
 saveCredential(space,'second',{enabled:true,appId:'two',ownerId:'two-user'});
 for(const platform of ['first','dashboard','web','hook']){
  const task={space_id:space,origin:JSON.stringify({platform})};
  assert.equal(ownerInboxFor(task)?.openId,'two-user');
 }
 saveCredential(space,'second',{enabled:true,appId:'two'});
 assert.equal(ownerInboxFor({space_id:space,origin:'{}'})?.privateOnly,true);
});

test('privacy and recipient checks apply to failure alerts, with independent retry windows per task and attempt',()=>{
 const add=()=> {
  const id=randomUUID();
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,attempts)
   VALUES(?,'co-beta','private input','test','blocked','work',?,?,?,1)`)
   .run(id,JSON.stringify({platform:'web',webThread:'personal'}),now(),now());
  return id;
 };
 const one=add(),two=add();
 for(const task of [one,one,two]) event('blocked','Task needs attention.',null,task);
 for(const id of [one,two]){
  const alert=latestOutbox('notice',id);
  assert.equal(alert?.origin.appId,'cli_beta_bot');
  assert.doesNotMatch(alert.body,/private input/);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE task_id=? AND kind='notice'").get(id).n,1);
 }
 db.prepare('UPDATE tasks SET attempts=2 WHERE id=?').run(one);
 event('blocked','Task needs attention.',null,one);
 assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE task_id=? AND kind='notice'").get(one).n,2);
});

test('delivery failure follows the task space, with no lookup of a same-named chat on another bot',async()=>{
 const {undelivered}=await import('../core/conversation/connectors.ts');
 const {registerChat}=await import('../core/conversation/chats.ts');
 registerChat('other-bot','co-nobot','oc_duplicate',{name:'Unrelated group'});
 const dest={platform:'feishu',appId:'cli_beta_bot',configSpace:'co-beta',chatId:'oc_duplicate',isPrivate:false};
 const id=enqueue(dest,'new delivery',{kind:'message'});
 undelivered(db.prepare('SELECT * FROM outbox WHERE id=?').get(id),'Connection refused',{space_id:'co-beta'},true);
 const row=db.prepare('SELECT origin,body FROM outbox ORDER BY rowid DESC LIMIT 1').get();
 assert.equal(JSON.parse(row.origin).appId,'cli_beta_bot');
 assert.doesNotMatch(row.body,/Unrelated group/);
});

test('recovered failures and restricted results use the originating workspace, even for a different target bot',async()=>{
 const {deliverOutbox,undelivered}=await import('../core/conversation/connectors.ts');
 const delivered=[];
 addChannel({id:'feishu',label:'Feishu',ownerDM:true,config:{save:'bot'},deliver:async(c,dest,row)=>{
  delivered.push({app:c.appId,dest,body:row.body});
  return 'sent';
 }});
 const id=randomUUID();
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,taint,created,updated)
  VALUES(?,'co-beta','private input','request','running','work',?,'["private"]',?,?)`)
  .run(id,JSON.stringify({platform:'web',webThread:'personal'}),now(),now());
 addChannel({id:'target',label:'Target',config:{save:'bot'}});
 saveCredential('co-nobot','target',{enabled:true,appId:'target-bot',ownerId:'target-owner'});
 const target={platform:'target',appId:'target-bot',configSpace:'co-nobot',chatId:'room',isPrivate:false};
 const receipt=enqueue(target,'recovered content',{kind:'message',taskId:id});
 undelivered(db.prepare('SELECT * FROM outbox WHERE id=?').get(receipt),'Rejected',null,true);
 const row=db.prepare('SELECT origin,body FROM outbox ORDER BY rowid DESC LIMIT 1').get();
 assert.equal(JSON.parse(row.origin).appId,'cli_beta_bot');
 assert.doesNotMatch(row.body,/private input|recovered content/);
 db.prepare("UPDATE outbox SET status='sent' WHERE status='pending'").run();
 enqueue(target,'restricted result',{kind:'result',taskId:id});
 await deliverOutbox();
 assert.equal(delivered.length,1);
 assert.equal(delivered[0].app,'cli_beta_bot');
 assert.equal(delivered[0].dest.openId,'ou_owner_beta');
 assert.equal(delivered[0].body,'restricted result');
});

test('explicit cross-workspace delivery requires live owner authorization and respects the private seat', async t=>{
 const {default:Fastify}=await import('fastify');
 const {messagesRoutes}=await import('../core/broker/routes/messages.ts');
 const {hash}=await import('../core/store.ts');
 const broker=Fastify();
 messagesRoutes(broker);
 t.after(()=>broker.close());
 function worker(space,origin,mode='work'){
  const id=randomUUID(),token=randomUUID();
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved) VALUES(?,?,'Report','body','running',?,?,?,?,?)")
   .run(id,space,mode,JSON.stringify(origin),now(),now(),now());
  db.prepare('INSERT INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)').run(hash(token),id,space,Date.now()+60000);
  return async(via,status)=>{
   const res=await broker.inject({method:'POST',url:'/send',headers:{authorization:'Bearer '+token},payload:{to:'owner',via,text:'report'}});
   assert.equal(res.statusCode,status,res.body);
   if(status===200)return latestOutbox('message',id);
   assert.equal(latestOutbox('message',id),null);
   return res.json();
  };
 }
 const member={platform:'feishu',appId:'cli_beta_bot',configSpace:'co-beta',chatId:'oc_duplicate',senderId:'user',delegated:true};
 const send=worker('co-beta',member);
 await send('private',403);
 const local=await send('Beta Team',200);
 assert.equal(local.origin.appId,'cli_beta_bot');
 assert.doesNotMatch(local.body,/Unrelated group/);
 const fallback=worker('co-nobot',{...member,configSpace:'co-nobot'});
 await fallback('co-beta',403);
 await fallback('co-nobot',400);
 assert.equal((await fallback(undefined,200)).origin.appId,'cli_supervisor');
 const owner={platform:'dashboard',isOwner:true,userId:'owner'};
 await worker('co-nobot',owner,'qa')('co-beta',403);
 await worker('co-nobot',{...member,delegated:false,ownerApproved:true,approvedBy:'owner'})('co-beta',403);
 await worker('co-nobot',{...member,delegated:false,isOwner:true})('co-beta',403);
 assert.equal((await worker('co-nobot',owner)('co-beta',200)).origin.appId,'cli_beta_bot');
 const privateTask=worker('private',owner);
 assert.match((await privateTask('co-beta',403)).error,/via/);
 assert.equal((await privateTask(undefined,200)).origin.privateOnly,true);
});

test('explicit via, private tasks and replaced supervisor credentials stay bound to a single owner route',async()=>{
 const {ownerInboxVia}=await import('../core/broker/inbox.ts');
 assert.equal(ownerInboxVia('Team'),null);
 assert.equal(ownerInboxVia('co-nobot'),null);
 assert.equal(ownerInboxVia('Beta Team')?.appId,'cli_beta_bot');
 const task={space_id:'private',origin:JSON.stringify({platform:'dashboard',configSpace:'co-beta'})};
 assert.equal(ownerInboxFor(task)?.chatId,'oc_sup_dm');
 saveCredential('private','feishu',{enabled:true,appId:'replacement',ownerId:'different',privateChatId:'new_dm'});
 assert.equal(ownerInboxFor(task),null);
 setSetting('supervisor',{spaceId:'private',kind:'feishu'});
 assert.equal(ownerInboxFor(task),null);
});
