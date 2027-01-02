import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';

const temp=mkdtempSync(join(tmpdir(),'im-language-'));
process.env.HERALD_DATA=temp;
process.env.HERALD_KEY=join(temp,'key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',defaultLocale:'zh-CN',agent:{name:'Helper'},owner:{name:'Owner'},extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,actorForUserId,bindChannelMember,setSetting,setUserMeta,saveCredential,withLocale,getLocale,t}=await import('../core/sdk.ts');
const {addChannel,channelOf}=await import('../core/channel.ts');
const {default:qq}=await import('../channels/qq/channel.ts');
const {default:weixin}=await import('../channels/weixin/channel.ts');
const {default:feishu}=await import('../channels/feishu/channel.ts');
const {cardFor}=await import('../channels/feishu/cards.ts');
const {cardActions}=await import('../channels/feishu/card-taps.ts');
const {extensions}=await import('../core/extensions.ts');
const {quiescent}=await import('../core/tasks/lifecycle.ts');
const {receive,flushInbound}=await import('../core/conversation/inbound.ts');
const {decidesApproval}=await import('../core/conversation/owner-commands.ts');
const config={appId:'bot',ownerId:'lead',enabled:true};
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('lab','Lab','company',?)").run(now());
for(const id of ['owner','alice','bob']){
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)").run(id,id,id==='owner'?'owner':'member',now(),now());
 db.prepare("INSERT INTO space_members VALUES('lab',?,'member',?)").run(id,now());
 setUserMeta(id,'language',{locale:id==='bob'?'zh-CN':'en'});
}
for(const channel of [qq,weixin,feishu]){
 addChannel(channel);
 saveCredential('lab',channel.id,config);
 for(const id of ['alice','bob'])bindChannelMember(actorForUserId('owner'),{platform:channel.id,appId:'bot',senderId:id},id);
}
setSetting('language:lab','zh-CN');
after(async()=>{await tick();db.close();rmSync(temp,{recursive:true,force:true});});
const row=id=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);

async function call(senderId,text,{isPrivate=true,platform='qq'}={}){
 const messageId=randomUUID();
 const m={messageId,senderId,text,senderName:senderId,chatId:isPrivate?'dm-'+senderId:'group',
  mentions:['self'],isPrivate,source:'event',created:now(),senderType:'user'};
 await receive({...channelOf(platform),react:undefined},'lab',config,m,{self:'self'});
 return db.prepare("SELECT body FROM outbox WHERE json_extract(origin,'$.messageId')=?").get(messageId)?.body;
}

test('parallel DMs resolve bound users independently and groups use the workspace language',async()=>{
 extensions.push({name:'sample',inbound:{async before(m){
  if(m.text!=='where')return;
  await tick();
  return {reply:t('English','中文')};
 }}});
 try{
  const result=await withLocale('en',()=>Promise.all([
   call('alice','where'),call('bob','where'),call('lead','where',{isPrivate:false}),call('unknown','where'),
  ]));
  assert.deepEqual(result,['English','中文','中文','中文']);
  assert.equal(getLocale(),'zh-CN');
 }finally{extensions.pop();}
 for(const channel of [qq,weixin]){
  assert.match(withLocale('en',()=>channel.greet('good morning',false)),/How can I help/);
  assert.match(withLocale('zh-CN',()=>channel.greet('hello',false)),/你好/);
 }
});

test('commands accept both languages, retain owner-only grants, and private refusals stay private',()=>quiescent(async()=>{
 const pending=id=>db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'lab','Plan','plan','awaiting_approval','work',?,?,?)")
  .run(id,JSON.stringify({platform:'qq',appId:'bot',configSpace:'lab',senderId:'alice',chatId:'group',isPrivate:false}),now(),now());
 pending('bead1234-a');
 assert.match(await call('lead','/状态'),/Helper status/);
 assert.match(await call('lead','/reset'),/fresh context/);
 assert.equal(await call('alice','/approve bead1234'),undefined);
 await flushInbound();
 assert.equal(row('bead1234-a').status,'awaiting_approval');
 assert.match(await call('lead','/APPROVE bead1234'),/^Approved: Plan$/);
 assert.equal(row('bead1234-a').status,'queued');
 assert.equal(JSON.parse(row('bead1234-a').origin).approvedBy,'owner');
 assert.ok(db.prepare("SELECT 1 FROM outbox WHERE body LIKE '%已批准「Plan」，开始处理。'").get());
 pending('fade1234-b');
 assert.equal(await call('lead','/reject fade1234',{isPrivate:false}),undefined);
 assert.equal(row('fade1234-b').status,'cancelled');
 for(const value of ['/approve','/REJECT','/批准','/拒绝'])assert.ok(decidesApproval(value));
 await tick();
}));

test('approval card language follows the recipient across async delivery and duplicate callbacks',async()=>{
 const id=randomUUID(),ref='face1234-c';
 const origin={platform:'feishu',configSpace:'lab',chatId:'dm-lead',senderId:'lead',appId:'bot',isPrivate:true};
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'lab','Plan','','awaiting_approval','work','{}',?,?)").run(ref,now(),now());
 db.prepare("INSERT INTO outbox(id,origin,body,kind,ref,status,created,platform_message_id) VALUES(?,?,'Plan','approval',?,'sent',?,'card')").run(id,JSON.stringify(origin),ref,now());
 const outbox=db.prepare('SELECT * FROM outbox WHERE id=?').get(id);
 const card=withLocale('zh-CN',()=>cardFor(outbox,origin));
 assert.equal(card.header.title.content,'Approve this request?');
 const buttons=card.body.elements.at(-1).columns.map(c=>c.elements[0]);
 assert.deepEqual(buttons.map(b=>[b.text.content,b.behaviors[0].value.choice]),[['Approve','yes'],['Reject','no']]);
 const ctx={receive:async m=>{
  assert.equal(m.text,'拒绝 face1234');
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(ref);
 }};
 const {onCardAction}=cardActions('lab','bot',ctx,()=> 'self',async()=>{});
 const tap=sender=>withLocale('zh-CN',()=>onCardAction({operator:{open_id:sender},context:{open_message_id:'card',open_chat_id:'dm-lead'},action:{value:{outbox:id,choice:'no'}}}));
 assert.equal((await tap('alice')).toast.type,'error');
 assert.equal((await tap('lead')).toast.content,'Rejected');
 assert.equal((await tap('lead')).toast.content,'Rejected');
 assert.equal(row(ref).status,'cancelled');
});

test('operation decisions match a complete verb independently of code spacing',()=>quiescent(async()=>{
 const id=randomUUID();
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'lab','Plan','','running','work','{}',?,?)").run(id,now(),now());
 for (const [index,verb] of ['no','NO #','deny ','reject','rejected ','拒绝','不同意 ','approve ','yes','批准'].entries()){
  const code='aa'+String(index).padStart(4,'0');
  db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES(?,?,'sample',?,'test','pending',?)").run(code,id,code,now());
  await call('lead',verb+code);
  assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get(code).status,index<7?'rejected':'approved',verb);
 }
 await tick();
}));

test('only the original private recipient can decide a direct operation by chat',()=>quiescent(async()=>{
 const id=randomUUID(),code='bd1234';
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
   VALUES(?,'lab','Plan','','running','work','{}',?,?)`).run(id,now(),now());
 db.prepare(`INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created,direct)
   VALUES(?,?,'sample','fp','private details','pending',?,1)`).run(code,id,now());
 const origin={platform:'qq',configSpace:'lab',appId:'bot',senderId:'lead',ownerDM:true,isPrivate:true,openId:'lead'};
 db.prepare(`INSERT INTO outbox(id,origin,body,kind,ref,status,created,task_id)
   VALUES(?,?,'Review','opapproval',?,'sent',?,?)`).run(randomUUID(),JSON.stringify(origin),code,now(),id);
 const status=()=>db.prepare('SELECT status FROM op_approvals WHERE id=?').get(code).status;
 const group=await call('lead','approve '+code,{isPrivate:false});
 assert.doesNotMatch(group||'',/private details/);
 assert.equal(status(),'pending');
 await call('lead','reject '+code,{platform:'weixin'});
 assert.equal(status(),'pending');
 await call('lead','approve '+code);
 assert.equal(status(),'approved');
 await tick();
}));
