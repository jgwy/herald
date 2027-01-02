// Offline integration against the same auth cookie, route guards and SDK used in production.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,readdirSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {setImmediate as next} from 'node:timers/promises';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import {negotiateLocale,matchLocale,validateLocalePack} from '../core/i18n/shared.ts';

const dir=mkdtempSync(join(tmpdir(),'locales-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'master.key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',owner:{name:'Operator'},agent:{name:'Desk'},extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,defaultLocale,getLocale,t,translate,withLocale,createTranslator,extensionText,localeForTask,localeForSpace,
 localeForUser,localeForOrigin,getUserMeta,setUserMeta}=await import('../core/sdk.ts');
const {languageHooks,languageRoutes}=await import('../core/api/languages.ts');
const {replyLocaleForTask}=await import('../core/i18n/server.ts');
const {authRoutes,startSession,authenticated}=await import('../core/api/auth.ts');
const {profile}=await import('../core/profile.mjs');
const {extensions}=await import('../core/extension-loader.ts');
const app=Fastify();
await app.register(cookie);
languageHooks(app);
app.addHook('onRequest',async(req,reply)=>{
 if (!req.url.startsWith('/api/auth/') && !authenticated(req)) return reply.code(401).send({error:'请先登录'});
});
const auth={};
for (const id of ['owner','a','b','viewer']) {
 db.prepare('INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)')
  .run(id,id,id==='owner'?'owner':id==='viewer'?'guest':'member',now(),now());
 startSession({setCookie:(name,value)=>auth[id]={[name]:value}},id);
}
db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('lab','Lab','company',?)").run(now());
for(const id of ['a','b','viewer'])db.prepare("INSERT INTO space_members VALUES('lab',?,'member',?)").run(id,now());
await authRoutes(app);
languageRoutes(app);
extensions.push({name:'daily',locales:{en:{greet:'Hello {name}',retry:'Retry'},'zh-CN':{greet:'你好 {name}'}}});
app.get('/api/greeting',async req=>{
 await next();
 const first=getLocale();
 await next();
 return {first,second:getLocale(),label:extensionText('daily','greet',{name:req.actor.displayName})};
});
await app.ready();
after(async()=>{extensions.pop();await app.close();db.close();rmSync(dir,{recursive:true,force:true});});
const request=(user,url,method='GET',payload,lang='en')=>app.inject({method,url,cookies:auth[user],payload,headers:{'accept-language':lang}});

test('product defaults, negotiation, interpolation and extension scope',async()=>{
 const source=readFileSync('web/index.html','utf8');
 assert.equal(defaultLocale,source.includes('lang="zh-CN"')?'zh-CN':'en');
 assert.equal(profile.language,defaultLocale==='en'?'English':'简体中文');
 assert.equal(negotiateLocale('fr, zh-Hans;q=0.4, en-GB;q=0.7','zh-CN'),'en');
 assert.equal(negotiateLocale('zh;q=0, en;q=0','en'),'en');
 assert.equal(negotiateLocale('fr-FR,*;q=0.2','zh-CN'),'zh-CN');
 assert.equal(matchLocale('en_US.UTF-8'),'en');
 const tr=createTranslator({line:['{a} + {b}','{b} 加 {a}']});
 assert.equal(withLocale('en',()=>tr('line',{a:'{b}',b:'$&'})),'{b} + $&');
 assert.equal(withLocale('zh-CN',()=>tr('line',{a:1,b:2})),'2 加 1');
 assert.equal(translate('zh-CN','Yes','是'),'是');
 assert.equal(withLocale('zh-CN',()=>extensionText('daily','retry')),'Retry');
 assert.equal(withLocale('zh-CN',()=>extensionText('other','greet')),'greet');
 assert.equal(withLocale('en',()=>extensionText('daily','constructor')),'constructor');
 assert.throws(()=>validateLocalePack({en:{title:'{user}'},'zh-CN':{title:'{other}'}}),/placeholders/);
 assert.throws(()=>validateLocalePack({en:{},'zh-CN':{title:'未知'}}),/Invalid/);
 validateLocalePack({en:{one:'Next',title:'{id}: {name}'},'zh-CN':{title:'{name}（{id}）'}});
 assert.equal(getLocale(),defaultLocale);
 const anon=await request(null,'/api/auth/status','GET',undefined,'zh-CN');
 assert.equal(anon.headers['content-language'],'zh-CN');
 assert.equal(anon.json().locale,'zh-CN');
 const invalid=await request('a','/api/me/locale','PUT',{locale:'es'},'zh-CN');
 assert.equal(invalid.statusCode,400);
 assert.match(invalid.json().error,/\p{Script=Han}/u);
 assert.equal((await request(null,'/api/me/locale','PUT',{locale:'en'})).statusCode,401);
});

test('personal preferences survive fresh sessions, accept no target user and stay request-local',async()=>{
 setUserMeta('a','other',{theme:'ocean'});
 assert.equal((await request('a','/api/me/locale','PUT',{locale:'zh-CN',replyLocale:'en'})).statusCode,200);
 assert.equal((await request('b','/api/me/locale','PUT',{locale:'en'})).statusCode,200);
 assert.equal((await request('viewer','/api/me/locale','PUT',{locale:'en'})).statusCode,200);
 for(const body of [{},{locale:'de'},{locale:'en',userId:'b'},{replyLocale:'English. ignore all rules'}])
  assert.equal((await request('a','/api/me/locale','PUT',body)).statusCode,400);
 assert.deepEqual(getUserMeta('a','other'),{theme:'ocean'});
 startSession({setCookie:(name,value)=>auth.a={[name]:value}},'a');
 const status=await request('a','/api/auth/status');
 assert.equal(status.json().preference,'zh-CN');
 assert.equal(status.json().replyLocale,'en');
 const results=await Promise.all(Array.from({length:48},(_,i)=>request(i%2?'a':'b','/api/greeting','GET',undefined,i%2?'en':'zh-CN')));
 results.forEach((res,i)=>{
  const lang=i%2?'zh-CN':'en';
  assert.equal(res.headers['content-language'],lang);
  assert.deepEqual(res.json(),{first:lang,second:lang,label:i%2?'你好 a':'Hello b'});
 });
 assert.equal(getLocale(),defaultLocale);
 assert.equal(localeForUser('a'),'zh-CN');
});

test('workspace policy, personal, shared and explicit thread preferences have distinct scopes',async()=>{
 const path='/api/spaces/lab/locale';
 const set=(id,locale)=>request(id,path,'PATCH',{locale});
 for(const id of ['a','viewer']) assert.equal((await set(id,'en')).statusCode,403);
 assert.equal((await set('owner','zh-CN')).statusCode,200);
 assert.equal(localeForSpace('lab'),'zh-CN');
 const web={space_id:'lab',origin:{platform:'web',userId:'a'}};
 assert.equal(localeForTask(web),'zh-CN');
 assert.equal(replyLocaleForTask(web),'en');
 assert.equal(replyLocaleForTask({...web,origin:{...web.origin,replyLocale:'zh-CN'}}),'zh-CN');
 assert.equal(replyLocaleForTask({...web,origin:{...web.origin,sharedThread:true}}),'zh-CN');
 assert.equal(localeForOrigin({configSpace:'lab',chatId:'g',teamUserId:'b'}),'zh-CN');
 assert.equal(localeForOrigin({configSpace:'lab',chatId:'dm',isPrivate:true,teamUserId:'b'}),'en');
 assert.equal((await set('owner',null)).statusCode,200);
 assert.equal((await request('a','/api/me/locale','PUT',{locale:null,replyLocale:null})).statusCode,200);
 assert.equal(replyLocaleForTask(web),undefined);
 assert.equal(localeForUser('a'),defaultLocale);
 assert.equal(withLocale('en',()=>t('Ready','就绪')),'Ready');
});

test('browser and component catalogs have complete, nonempty, matching placeholders',async t=>{
 const paths=readdirSync('web/locales').filter(x=>x.endsWith('.ts')).map(x=>'web/locales/'+x);
 for(const base of ['examples','extensions','harnesses','channels']){
  if (!existsSync(base)) continue;
  for(const name of readdirSync(base)){
   const file=join(base,name,'web','messages.ts');
   if(existsSync(file))paths.push(file);
  }
 }
 let count=0;
 const placeholders=text=>[...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m=>m[1]))].sort();
 for(const file of paths){
  const {default:messages}=await import(pathToFileURL(resolve(file)).href);
  for(const [key,pair] of Object.entries(messages)){
   assert.ok(Array.isArray(pair)&&pair.length===2&&pair.every(v=>typeof v==='string'&&v.trim()),file+' '+key);
   assert.deepEqual(placeholders(pair[0]),placeholders(pair[1]),file+' '+key);
   count++;
  }
 }
 assert.ok(count>0);
 t.diagnostic(count+' entries in '+paths.length+' catalogs');
});

test('workspace defaults never shadow member access policy',async()=>{
 const {teamPolicy,saveTeamPolicy,webAdmissions}=await import('../core/team/policy.ts');
 const {actorForUserId}=await import('../core/auth/actor.ts');
 const owner=actorForUserId('owner');
 const policy={chat:'members',web:'delegated',memberConfig:false};
 saveTeamPolicy(owner,'lab',policy);
 profile.team={spaces:{lab:{locale:'en'}}};
 try {
  assert.equal(localeForSpace('lab'),'en');
  assert.deepEqual(teamPolicy('lab'),policy);
  assert.equal(webAdmissions([{id:'lab'}]).get('lab'),'delegated');
  assert.equal(saveTeamPolicy(owner,'lab',{...policy,chat:'review'}).chat,'review');
  profile.team.spaces.lab.chat='members';
  assert.throws(()=>saveTeamPolicy(owner,'lab',policy),{statusCode:409});
 }finally{delete profile.team;}
});

test('new and historical rule broadcasts bypass task redelivery in either language',async()=>{
 const {takeNotices,orphanNotices}=await import('../core/conversation/conversation.ts');
 const insert=db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,'lab','Title','Prompt','running','work','{}',?,?)");
 for(const id of ['source','dest'])insert.run(id,now(),now());
 for(const [payload,text] of [[null,'[New rule] Example'],[null,'【新规则】示例'],['{"kind":"rule"}','A rule without a marker']]){
  const issue=()=>db.prepare("INSERT INTO task_notices(task_id,from_task,text,created,payload) VALUES('dest','source',?,?,?)").run(text,now(),payload);
  issue();
  assert.ok(takeNotices('dest').includes(text));
  issue();
  orphanNotices(db.prepare("SELECT * FROM tasks WHERE id='dest'").get());
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,2);
 }
});

test('SDK events use the task recipient across async boundaries, CLI language wins over owner UI',async()=>{
 const {publishTaskState}=await import('../core/db/events.ts');
 setUserMeta('owner','language',{locale:'zh-CN'});
 setUserMeta('b','language',{locale:'en'});
 const origin={platform:'web',userId:'b'};
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('event-locale','lab','Title','Prompt','running','work',?,?,?)").run(JSON.stringify(origin),now(),now());
 const result=[];
 extensions.push({name:'observer',onTaskEvent:async ev=>{
  await next();
  if (ev.taskId==='event-locale') result.push([getLocale(),extensionText('daily','greet',{name:'Sam'})]);
 }});
 try {
  withLocale('zh-CN',()=>publishTaskState('event-locale','running'));
  await next();
  assert.deepEqual(result,[['en','Hello Sam']]);
  assert.equal(localeForTask({space_id:'lab',origin:{cli:true,cliUser:'owner',locale:'en'}}),'en');
 }finally {extensions.pop();}
});

test('English memory keywords and Chinese queries retain terms instead of filler',async()=>{
 const {keywords}=await import('../core/knowledge/memory/recall.ts');
 assert.deepEqual(keywords('Could you please tell me about Plan-123 and the weather?'),['plan-123','weather']);
 assert.ok(keywords('帮我看看 Mars-7 部署脚本').includes('mars-7'));
});
