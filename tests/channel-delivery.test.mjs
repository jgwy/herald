import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';

const root = mkdtempSync(join(tmpdir(),'channel-delivery-'));
process.env.HERALD_DATA=join(root,'data');
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_PROFILE='{"extensions":[]}';
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,saveCredential,setSetting}=await import('../core/sdk.ts');
const {default:feishu}=await import('../channels/feishu/channel.ts');
const {default:qq}=await import('../channels/qq/channel.ts');
const {qqToken}=await import('../channels/qq/qq.ts');
const bot={appId:'bot',appSecret:'unused',ownerId:'owner',enabled:true};
after(()=>{db.close();rmSync(root,{recursive:true,force:true});});

test('simultaneous senders share member pages and a group shares its send budget',async t=>{
 let pages=0,dispatcher;
 const inbound=[],sent=[];
 t.mock.method(lark.Client.prototype,'request',async function(){
  this.im.chatMembers.get=async({params})=>{
   pages++;
   await new Promise(resolve=>setImmediate(resolve));
   const id=params.page_token?'two':'one';
   return {data:{items:[{member_id:id,name:id.toUpperCase()}],has_more:id==='one',page_token:'next'}};
  };
  this.im.message.create=async({data})=>{
   sent.push({at:performance.now(),id:data.uuid});
   return {code:0,data:{message_id:data.uuid}};
  };
  return {bot:{open_id:'self'}};
 });
 t.mock.method(lark.WSClient.prototype,'start',async opts=>{dispatcher=opts.eventDispatcher;});
 t.mock.method(lark.WSClient.prototype,'close',()=>{});
 saveCredential('team','feishu',bot);
 const live=await feishu.start('team',bot,{status:()=>{},receive:async m=>inbound.push(m.senderName)});
 t.after(()=>live.stop());
 const incoming=id=>dispatcher.invoke({schema:'2.0',header:{event_type:'im.message.receive_v1',app_id:'bot'},
  event:{sender:{sender_type:'user',sender_id:{open_id:id}},message:{chat_id:'room',message_id:'om_'+id,
   message_type:'text',content:'{"text":"hello"}',chat_type:'group'}}},{needCheck:false});
 await Promise.all([incoming('one'),incoming('two')]);
 assert.deepEqual(inbound.sort(),['ONE','TWO']);
 assert.equal(pages,2);
 const send=(chatId,id)=>feishu.deliver(bot,{chatId,platform:'feishu',configSpace:'team'},
  {id,kind:'message',body:'ok'},[],[]);
 await Promise.all(Array.from({length:5},(_,i)=>send('room',String(i))));
 const sixth=send('room','last');
 assert.equal(await send('elsewhere','other'),'other');
 assert.equal(await sixth,'last');
 assert.deepEqual(sent.slice(-2).map(x=>x.id),['other','last']);
 assert.ok(sent.at(-1).at-sent[0].at>=950);
});

test('QQ coalesces token refreshes and never caches an old credential over a new one',async t=>{
 let calls=0;
 const pending=Promise.withResolvers();
 t.mock.method(globalThis,'fetch',async()=>{
  calls++;
  if(calls===1)return pending.promise;
  return Response.json({access_token:'new',expires_in:7200});
 });
 const requests=Array.from({length:10},()=>qqToken(bot));
 assert.equal(calls,1);
 const updated={...bot,appSecret:'changed'};
 assert.equal(await qqToken(updated),'new');
 pending.resolve(Response.json({access_token:'old',expires_in:'7200'}));
 assert.deepEqual(await Promise.all(requests),Array(10).fill('old'));
 assert.equal(await qqToken(updated),'new');
 assert.equal(calls,2);
});

test('QQ passive replies retain distinct per-part sequences on retry, and failures stay scoped',async t=>{
 const config={...bot,appId:'qq-test'};
 const origin={platform:'qq',configSpace:'team',chatId:'room',messageId:'question',msgTime:new Date().toISOString()};
 const frames=[];
 let reject=false;
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  if(url.endsWith('/getAppAccessToken'))return Response.json({access_token:'test',expires_in:7200});
  assert.match(url,/\/v2\/groups\/room\/messages$/);
  frames.push(JSON.parse(options.body));
  if(reject)return Response.json({code:22009,message:'msg limit exceed'},{status:429});
  return Response.json({id:'sent-'+frames.length});
 });
 const send=()=>qq.deliver(config,origin,{id:'receipt',body:'a'.repeat(2999)+'🎉!'},[],[]);
 await send();await send();
 assert.equal(frames.length,4);
 assert.equal(frames.map(f=>f.markdown.content).every(s=>s.isWellFormed()),true);
 assert.deepEqual(frames.slice(0,2),frames.slice(2));
 assert.notEqual(frames[0].msg_seq,frames[1].msg_seq);
 assert.ok(frames.every(f=>f.msg_id==='question' && Number.isInteger(f.msg_seq)));
 setSetting('supervisor',{spaceId:'team',kind:'feishu'});
 saveCredential('team','feishu',{...bot,privateChatId:'private'});
 reject=true;
 await assert.rejects(qq.deliver(config,origin,{id:'more',body:'private text'},[],[]),/22009/);
 assert.equal(db.prepare("SELECT count(*) AS n FROM outbox WHERE body LIKE '%private text%'").get().n,0);
});

test('QQ authorization failure evicts the stale token without replaying the send',async t=>{
 const config={...bot,appId:'auth-expired'};
 const origin={platform:'qq',configSpace:'team',chatId:'room',messageId:'question',msgTime:new Date().toISOString()};
 let refresh=0,sends=0;
 t.mock.method(globalThis,'fetch',async url=>{
  if(url.endsWith('/getAppAccessToken'))return Response.json({access_token:'test-'+ ++refresh,expires_in:7200});
  sends++;
  return Response.json({message:'unauthorized'},{status:401});
 });
 await assert.rejects(qq.deliver(config,origin,{id:'request',body:'text'},[],[]),/401/);
 assert.equal(sends,1);
 assert.equal(await qqToken(config),'test-2');
});

test('Feishu never spills a missing or withdrawn thread reply into the main chat',async t=>{
 const c={...bot,appId:'thread-bot'};
 let creates=0;
 const replies=[];
 t.mock.method(lark.Client.prototype,'request',async function(){
  this.im.message.create=async()=>{creates++;return {code:0,data:{message_id:'om_broadcast'}};};
  this.im.message.reply=async({path,data})=>{
   replies.push([path.message_id,data.reply_in_thread]);
   return {code:230011,msg:'withdrawn'};
  };
  return {bot:{open_id:'self'}};
 });
 t.mock.method(lark.WSClient.prototype,'start',async()=>{});
 t.mock.method(lark.WSClient.prototype,'close',()=>{});
 saveCredential('team','feishu',c);
 const live=await feishu.start('team',c,{status:()=>{},receive:async()=>{}});
 t.after(()=>live.stop());
 const send=origin=>feishu.deliver(c,{platform:'feishu',appId:c.appId,configSpace:'team',chatId:'thread-chat',...origin},
  {id:'thread-send',kind:'message',body:'reply'},[],[]);
 const add=(app,id)=>db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,thread_id,created,source,addressed,for_owner,implicit)
  VALUES(?,'team',?,'thread-chat',?,'user','member','user','hello','[]','omt_target',?,'event',1,0,0)`).run(id,app,id,new Date().toISOString());
 add('other-bot','om_other');
 await assert.rejects(send({messageId:'omt_target'}));
 assert.equal(replies.length,0);
 add(c.appId,'om_same');
 await assert.rejects(send({messageId:'omt_target'}));
 await assert.rejects(send({messageId:'om_withdrawn',inThread:true}));
 assert.deepEqual(replies,[['om_same',true],['om_withdrawn',true]]);
 assert.equal(creates,0);
});
