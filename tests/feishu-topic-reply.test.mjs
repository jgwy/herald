import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import fastify from 'fastify';
import {createRequire} from 'node:module';

test('replying to a peer under the same root stays in the Feishu topic when replyTo changes',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'topic-reply-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 process.env.HERALD_DATA=process.env.HERALD_DATA=dir;
 process.env.HERALD_KEY=process.env.HERALD_KEY=join(dir,'key');
 process.env.HERALD_PROFILE=JSON.stringify({extensions:[],groupQuietHours:false});
 writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
 const config={enabled:true,appId:'app',appSecret:'unused',ownerId:'owner'};
 const chatId='room',root='om_root',peer='om_peer',topic='omt_topic';
 const calls=[];
 const lark=createRequire(import.meta.url)('@larksuiteoapi/node-sdk');
 // Replace the SDK constructor before importing the channel, including clients
 // created separately for delivery. No chat connection is needed.
 const original=lark.Client;
 t.after(()=>{lark.Client=original;});
 lark.Client=class {
  im={message:{
   get:async({path})=>({code:0,data:{items:[{thread_id:path.message_id===peer?topic:undefined}]}}),
   reply:async({path,data})=>{
    calls.push(['reply',path.message_id,data.reply_in_thread]);
    return {code:0,data:{chat_id:chatId,message_id:'om_sent_'+calls.length,thread_id:data.reply_in_thread?topic:undefined}};
   },
   create:async()=>{
    calls.push(['create',chatId]);
    return {code:0,data:{chat_id:chatId,message_id:'om_sent_'+calls.length}};
   },
  }};
 };
 const {db,now,hash,saveCredential,record}=await import('../core/sdk.ts');
 t.after(()=>db.close());
 const {addChannel}=await import('../core/channel.ts');
 const {default:feishu}=await import('../channels/feishu/channel.ts');
 const {messagesRoutes}=await import('../core/broker/routes/messages.ts');
 const app=fastify();
 messagesRoutes(app);
 t.after(()=>app.close());
 addChannel(feishu);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('team','Team','company',?)").run(now());
 saveCredential('team','feishu',config);
 const request={messageId:root,chatId,senderId:'member',senderName:'Member',senderType:'user',mentions:['self','peer'],
  text:'Please discuss this in a topic.',threadId:null,isPrivate:false,created:now(),source:'event'};
 record('team',config.appId,request,'self','owner');
 // A different bot replied to the root before our first post.
 record('team',config.appId,{...request,messageId:peer,replyTo:root,threadId:topic,
  senderType:'app',senderId:'peer',senderName:'Peer',mentions:[],text:'Here are two options.'},'self','owner');
 const origin={platform:'feishu',configSpace:'team',appId:config.appId,chatId,messageId:root,threadId:null,
  senderId:'member',senderType:'user',senderName:'Member',isPrivate:false,globalGroup:false,isOwner:false,selfId:'self',delegated:true};
 db.prepare(`INSERT INTO tasks(id,space_id,status,title,prompt,mode,origin,created,updated,approved,attempts)
  VALUES('work','team','running','Discussion',?,'work',?,?,?,?,1)`).run(request.text,JSON.stringify(origin),now(),now(),now());
 const token=randomBytes(16).toString('hex');
 db.prepare("INSERT INTO worker_tokens VALUES(?,'work','team',?)").run(hash(token),Date.now()+60000);
 async function send(payload){
  const response=await app.inject({method:'POST',url:'/send',headers:{authorization:'Bearer '+token},payload});
  assert.equal(response.statusCode,200,response.body);
  const row=db.prepare('SELECT * FROM outbox WHERE id=?').get(response.json().id);
  assert.equal(row.status,'pending');
  const target=JSON.parse(row.origin);
  const id=await feishu.deliver(config,target,row,[],[]);
  db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=? WHERE id=?").run(id,now(),row.id);
  return target;
 }
 await send({chatId,replyTo:root,text:'[话题] Let us compare both proposals.'});
 const second=await send({chatId,replyTo:peer,text:'For example, the first option takes less time.'});
 assert.deepEqual(calls,[['reply',root,true],['reply',peer,true]]);
 assert.equal(second.threadId,topic);
});
