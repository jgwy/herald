// Install a channel from a separate checkout and provision it with an authenticated extension.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import test, {after} from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import {build} from 'vite';

const dir=mkdtempSync(join(tmpdir(),'channel-setup-'));
const source=join(dir,'channels','sample');
const ext=join(dir,'wizard');
process.env.HERALD_PROFILE=JSON.stringify({agent:{name:'Assistant'},owner:{name:'Owner'},mode:'team',extensions:[]});
process.env.HERALD_DATA=join(dir,'data');
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_CHANNELS=join(dir,'channels');
process.env.HERALD_EXTENSIONS=ext;
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
for (const [folder,name] of [[source,'sample'],[ext,'wizard']]) {
 mkdirSync(join(folder,'web'),{recursive:true});
 writeFileSync(join(folder,name==='sample'?'channel.json':'extension.json'),JSON.stringify({
  name,description:name,version:'1.0.0',herald:'>=0.2',requiresSdk:['channel.setup','channel.external'],
 }));
}
writeFileSync(join(source,'channel.ts'),`
 import {defineChannel} from '@herald/sdk';
 export default defineChannel({
  id:'sample',label:'Sample',appName:'Sample',scenes:{primary:true},
  config:{save:'bot',secrets:[],linked:['sample-login']},
  configView:async (_space,c)=>({appSecret:c.appSecret,display:'active'}),
  card:c=>({configured:!!c?.appId}),
  start(space,config,ctx){ctx.status('running'); return {stop(){}};},
  deliver:async()=>null,
  admit:(_c,sender,m)=>m.isPrivate || sender==='allowed',
  resolveChat:async (_c,_space,id)=>id==='room'?{member:true,name:'Room'}:null,
 });
`);
writeFileSync(join(source,'web/index.tsx'),`
 import {ConnectorCard,defineWebExtension} from '@herald/sdk/web';
 export default defineWebExtension({connectors:{sample:({space})=>
  <ConnectorCard space={space} connector="sample">External channel fixture</ConnectorCard>}});
`);
writeFileSync(join(ext,'web/index.tsx'),`
 import {defineWebExtension} from '@herald/sdk/web';
 export default defineWebExtension({slots:{channelSetup:({channel})=>channel==='sample'?<span>Provision account</span>:null}});
`);
writeFileSync(join(ext,'index.ts'),`
 import {channelSetup,defineExtension,requireRole} from '@herald/sdk';
 export default defineExtension({
  routes(app){
   const target={channel:'sample',provider:'local',spaceId:'lab'};
   app.post('/api/wizard/start', async req=>channelSetup.begin(requireRole(req,['owner','admin']),target));
   app.post('/api/wizard/finish', async req=>channelSetup.finish(requireRole(req,['owner','admin']),target,
    (req.body as {state:string}).state,{appId:'original',appSecret:'test-only-secret',enabled:true}));
  }
 });
`);
const {loadChannels}=await import('../core/channel.ts');
const {loadExtensions,mountRoutes}=await import('../core/extensions.ts');
const {db,now,channelSetup,channelOf,actorForUserId,saveCredential,credential,restartConnectors,getSetting,setSetting}=await import('../core/sdk.ts');
const {connectionsRoutes}=await import('../core/api/connections.ts');
const {authenticated,startSession}=await import('../core/api/auth.ts');
await loadChannels();
await loadExtensions();
db.prepare("INSERT INTO spaces(id,name,kind,platform,created) VALUES('lab','Lab','company','sample',?)").run(now());
const app=Fastify();
await app.register(cookie);
app.addHook('onRequest',async(req,reply)=>{if (!authenticated(req)) return reply.code(401).send({});});
connectionsRoutes(app);
mountRoutes(app);
const sessions={};
for (const user of ['owner','admin','member']) {
 db.prepare('INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)').run(user,user,user,now(),now());
 startSession({setCookie(name,value){sessions[user]={[name]:value};}},user);
}
const owner=actorForUserId('owner');
const target={spaceId:'lab',channel:'sample',provider:'local'};
const api=(url,method='POST',payload,user='owner')=>app.inject({method,url,payload,cookies:sessions[user]});
const config='/api/config/lab/sample';
after(async()=>{await app.close();db.close();rmSync(dir,{recursive:true,force:true});});

test('external channel and setup slot compile and load through the SDK', async()=>{
 assert.equal(channelOf('sample').dir,source);
 for(const [op,path] of [['check-channel',process.env.HERALD_CHANNELS],['check',ext]]){
  const result=execFileSync(process.execPath,['scripts/sdk.mjs',op,path],{encoding:'utf8'});
  assert.match(result,/SDK check: OK/);
 }
 const reserved=join(dir,'web');
 mkdirSync(reserved);
 writeFileSync(join(reserved,'channel.json'),JSON.stringify({name:'web',version:'1.0.0',description:'fixture',herald:'*'}));
 assert.throws(()=>execFileSync(process.execPath,['scripts/sdk.mjs','check-channel',reserved],{stdio:'pipe'}),
  err=>/reserved channel/.test(err.stderr.toString()));
 const {output}=await build({configFile:resolve('web/vite.config.ts'),logLevel:'error',build:{write:false,minify:false}});
 const js=output.map(chunk=>chunk.code).join('');
 assert.match(js,/External channel fixture/);
 assert.match(js,/Provision account/);
});

test('a verified handoff activates once, rejects other actors and never returns credentials',async()=>{
 assert.equal((await api('/api/wizard/start','POST',{},'member')).statusCode,403);
 const {state}= (await api('/api/wizard/start')).json();
 assert.ok(state);
 const finish=(user)=>api('/api/wizard/finish','POST',{state},user);
 assert.equal((await finish('admin')).statusCode,409);
 const responses=await Promise.all([finish('owner'),finish('owner')]);
 assert.deepEqual(responses.map(r=>r.statusCode).sort(),[200,409]);
 assert.deepEqual(responses.find(r=>r.statusCode===200).json(),{configured:true,connected:true});
 const visible=await api(config,'GET');
 assert.equal(visible.json().appId,'original');
 assert.equal(visible.json().display,'active');
 assert.deepEqual(visible.json().saved,['appSecret']);
 assert.doesNotMatch(visible.body,/test-only-secret/);
 assert.equal(getSetting('connections')['lab:sample'].message,'running');
});

test('a scoped administrator cannot bind, take over or remove an owner connection',async()=>{
 const admin=actorForUserId('admin');
 const restricted={...owner,spaces:['lab']};
 const privileged={ownerId:'operator',privateChatId:'dm',supervisor:true};
 for (const actor of [admin,restricted]) {
  const {state}=channelSetup.begin(actor,target);
  await assert.rejects(channelSetup.finish(actor,target,state,privileged),{statusCode:403});
 }
 assert.equal((await api(config,'PUT',privileged,'admin')).statusCode,403);
 assert.equal((await api(config,'PUT',{listenChats:['room']},'admin')).statusCode,200);
 assert.equal((await api(config,'PUT',privileged)).statusCode,200);
 assert.equal((await api(config,'DELETE',undefined,'admin')).statusCode,403);
 assert.equal((await api(config,'PUT',{appId:'other',appSecret:'sample'},'admin')).statusCode,403);
 assert.throws(()=>channelSetup.begin(admin,target),{statusCode:403});
 assert.equal((await api(config,'PUT',{ownerId:'',privateChatId:'',supervisor:false})).statusCode,200);
});

test('expired, cancelled, stale and narrowed requests cannot change the current connection',async()=>{
 const begin=()=>channelSetup.begin(owner,target).state;
 assert.throws(()=>channelSetup.begin(owner,{...target,provider:undefined}),{statusCode:400});
 const finish=(state,actor=owner,t=target)=>channelSetup.finish(actor,t,state,{appId:'next',appSecret:'fixture'});
 const first=begin(),next=begin();
 await assert.rejects(finish(first),{statusCode:409});
 await assert.rejects(finish(next,owner,{...target,provider:'different'}),{statusCode:409});
 await assert.rejects(finish(next,{...owner,spaces:[]}),{statusCode:403});
 channelSetup.cancel(owner,target,next);
 await assert.rejects(finish(next),{statusCode:409});
 const expired=begin();
 const key=db.prepare("SELECT key FROM settings WHERE key LIKE 'channelSetup:%'").get().key;
 setSetting(key,{...getSetting(key),expires:0});
 await assert.rejects(finish(expired),{statusCode:409});
 const stale=begin();
 assert.equal((await api(config,'PUT',{ownerId:'operator',privateChatId:'dm',supervisor:true})).statusCode,200);
 await assert.rejects(finish(stale),{statusCode:409});
 saveCredential('lab','sample-login',{active:true});
 assert.equal((await api(config,'PUT',{appId:'new'})).statusCode,400);
 assert.equal((await api(config,'PUT',{appId:'new',appSecret:'replacement',enabled:true})).statusCode,200);
 assert.equal(credential('lab','sample-login'),null);
 assert.equal(credential('lab','sample').ownerId,'');
 assert.equal(getSetting('supervisor'),null);
});

test('private and group admission, scoped membership refresh and explicit replacement',async()=>{
 const {channelDirs}=await import('../core/extension-paths.ts');
 const {receive}=await import('../core/conversation/inbound.ts');
 const ch=channelOf('sample');
 assert.deepEqual(channelDirs(['/builtins/sample'],source,'sample'),[source]);
 assert.throws(()=>channelDirs(['/builtins/sample'],source,''),/duplicate/);
 assert.throws(()=>channelDirs(['/builtins/sample'],'','sample'),/Missing/);
 const message={messageId:'denied',chatId:'room',senderId:'other',senderName:'Test',senderType:'user',
  text:'report',mentions:['bot'],isPrivate:false,created:now(),source:'event'};
 const config=credential('lab','sample');
 await receive(ch,'lab',config,message,{self:'bot'});
 assert.equal(db.prepare("SELECT handled FROM chat_messages WHERE message_id='denied'").get().handled,'denied');
 const {chatContext}=await import('../core/conversation/chats.ts');
 assert.doesNotMatch(chatContext(config.appId,'room',now()).recent,/report/);
 assert.equal(ch.admit(config,'other',{...message,isPrivate:true}),true);
 await assert.rejects(channelSetup.refreshGroup(actorForUserId('member'),'lab','sample','room'),{statusCode:403});
 assert.equal(await channelSetup.refreshGroup(owner,'lab','sample','unknown'),null);
 assert.equal((await channelSetup.refreshGroup(owner,'lab','sample','room')).member,true);
 assert.equal(db.prepare("SELECT member FROM chats WHERE chat_id='room'").get().member,1);
 ch.resolveChat=async()=>{saveCredential('lab','sample',{...config,appSecret:'changed'});return {member:false};};
 await assert.rejects(channelSetup.refreshGroup(owner,'lab','sample','room'),{statusCode:409});
 assert.equal(db.prepare("SELECT member FROM chats WHERE chat_id='room'").get().member,1);
});

test('revoking a connection during startup prevents stale events and closes the late transport',async()=>{
 let resume,ctx,closed=false;
 channelOf('sample').start=(_,__,hooks)=>new Promise(resolve=>{
  ctx=hooks;
  resume=()=>resolve({stop(){closed=true;}});
 });
 const starting=restartConnectors('lab','sample');
 const {state}=channelSetup.begin(owner,target);
 assert.equal((await api(config,'DELETE')).statusCode,200);
 await assert.rejects(channelSetup.finish(owner,target,state,{}),{statusCode:409});
 ctx.status('stale');
 resume();
 assert.equal(await starting,false);
 assert.equal(closed,true);
 assert.equal(credential('lab','sample'),null);
 assert.equal(getSetting('connections')['lab:sample'],undefined);
});
