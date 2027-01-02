// The executable and web help share one command catalog. Keep transport fields language-neutral.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';

const root=mkdtempSync(join(tmpdir(),'cli-language-'));
process.env.HERALD_PROFILE=JSON.stringify({agent:{name:'Relay'},publicUrl:'https://local.invalid',extensions:[]});
process.env.HERALD_DATA=join(root,'data');
process.env.HERALD_KEY=join(root,'key');
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
await import('../channels/cli/guest.ts');
const {cliRoutes}=await import('../channels/cli/server.ts');
const {db,saveCredential}=await import('../core/store.ts');
const {languageHooks}=await import('../core/api/languages.ts');
const {defaultLocale}=await import('../core/i18n/server.ts');
const {isLocale}=await import('../core/i18n/shared.ts');
const app=Fastify();
languageHooks(app);
cliRoutes(app);
after(async()=>{await app.close();db.close();rmSync(root,{recursive:true,force:true});});

const read=(url,lang,accept='text/html')=>app.inject({url,headers:{'accept-language':lang,accept}});
test('concurrent CLI pages isolate locale-specific help, install text and release notes',async()=>{
 const [en,zh,explicit,hk,tw,plain,logEn,logZh,installer]=await Promise.all([
  read('/cli','en'),read('/cli','zh-Hans'),read('/cli/?lang=zh-CN','en'),
  read('/cli?lang=zh-HK','en'),read('/cli?lang=zh-TW','en'),
  read('/cli','en','text/plain'), read('/cli/changelog?latest=1&format=json','en'),
  read('/cli/changelog?latest=1&format=json','zh-CN'),read('/cli/install.sh','zh-CN'),
 ]);
 assert.equal(en.headers['content-language'],'en');
 assert.match(en.headers.vary,/Accept-Language/i);
 assert.match(en.headers.vary,/\bAccept\b/);
 assert.match(en.body,/<html lang="en">/);
 assert.match(en.body,/Send a request and wait for the answer/);
 assert.match(en.body,/\?lang=zh-HK/);
 assert.match(en.body,/\?lang=zh-TW/);
 assert.match(en.body,/--lang zh-HK/);
 assert.match(en.body,/--lang zh-TW/);
 assert.match(plain.body,/## Commands/);
 assert.match(zh.body,/<html lang="zh-CN">/);
 assert.match(zh.body,/提交请求并等待答复/);
 assert.doesNotMatch(zh.body,/Send a request and wait for the answer/);
 assert.doesNotMatch(zh.body,/知道要跑什么时/);
 assert.equal(explicit.body,zh.body);
 assert.equal(hk.statusCode,200);
 assert.equal(tw.statusCode,200);
 assert.match(hk.body,/繁體中文（香港）/);
 assert.match(tw.body,/正體中文（台灣）/);
 if (isLocale('zh-HK') && isLocale('zh-TW')) {
  assert.equal(hk.headers['content-language'],'zh-HK');
  assert.equal(tw.headers['content-language'],'zh-TW');
  assert.match(hk.body,/<html lang="zh-HK">/);
  assert.match(tw.body,/<html lang="zh-TW">/);
  assert.match(hk.body,/密鑰/);
  assert.match(hk.body,/帳戶/);
  assert.match(hk.body,/檔案/);
  assert.match(hk.body,/登入/);
  assert.match(tw.body,/金鑰/);
  assert.match(tw.body,/帳號/);
  assert.match(tw.body,/檔案/);
  assert.match(tw.body,/登入/);
 }
 assert.match(installer.body,/下一步运行/);
 for(const [lang, pattern] of [['zh-HK',/香港繁體中文/],['zh-TW',/台灣正體中文/]]){
  const release=(await read('/cli/changelog?latest=1&format=json',lang)).json()[0];
  assert.match(release.items[0],pattern);
  assert.equal(release.version,logZh.json()[0].version);
 }
 assert.match(logEn.json()[0].items[0],/Traditional Chinese/);
 assert.match(logZh.json()[0].items[0],/香港繁体中文/);
 assert.equal(logEn.json()[0].version,logZh.json()[0].version);
 assert.match((await read('/api/auth/feishu/start','zh-CN')).body,/尚未配置飞书登录/);
 assert.match((await read('/api/auth/feishu/start','en')).body,/Feishu sign-in is not configured/);
});

test('CLI OAuth callbacks retain the terminal language across a browser switch',async()=>{
 saveCredential('private','feishu_login',{appId:'fixture',appSecret:'local'});
 const begin=await app.inject({method:'POST',url:'/api/cli/login/start',headers:{'accept-language':'en'}});
 assert.equal(begin.statusCode,200);
 const start=new URL(begin.json().url);
 const redirect=await read(start.pathname+start.search,'zh-CN');
 const state=new URL(redirect.headers.location).searchParams.get('state');
 assert.ok(state);
 // Cancel before any token exchange.
 const callback=await read('/api/auth/feishu/callback?state='+encodeURIComponent(state),'zh-CN');
 assert.equal(callback.statusCode,400);
 assert.equal(callback.headers['content-language'],'en');
 assert.match(callback.body,/Feishu returned no authorization/);
});

test('language flag overrides environment and terminal without translating payloads or user content',async()=>{
 const binary=join(root,'cli.mjs');
 const mock=join(root,'mock.mjs');
 const config=join(root,'herald');
 mkdirSync(config);
 writeFileSync(join(config,'config.json'),JSON.stringify({role:'owner',key:'local-fixture'}),{mode:0o600});
 writeFileSync(binary,(await read('/cli/herald','en')).body);
 writeFileSync(mock,`
  import assert from 'node:assert/strict';
  globalThis.fetch=async (url,opts={})=>{
   const path=new URL(url).pathname;
   if(path==='/cli/version') return Response.json({latest:true});
   if(process.env.EXPECT) assert.equal(opts.headers['accept-language'],process.env.EXPECT);
   if(path==='/api/cli/client')return Response.json({id:'owner',role:'owner',name:'项目用户',scripts:[
    "commands.custom={tier:'visitor',summary:cliT('Custom command line','自定义命令行软件数据'),run:async()=>console.log(locale)}"
   ]});
   if(path==='/api/cli/files'&&opts.method==='DELETE')return Response.json({removed:new URL(url).searchParams.get('path')});
   if(path==='/api/cli/tasks/abcd')return Response.json({id:'abcd',status:'complete',result:'Mixed 内容'});
   if(path==='/api/cli/tasks')return Response.json([{id:'abcd',status:'complete',title:'Mixed 内容',created:'2026-01-01'}]);
   if(path==='/cli/changelog')return new Response(opts.headers['accept-language']);
   throw Error('Unexpected path '+path);
  };
 `);
 function run(args,env={},expected=0) {
  const r=spawnSync(process.execPath,['--import',mock,binary,...args],{encoding:'utf8',timeout:5000,
   env:{PATH:process.env.PATH,XDG_CONFIG_HOME:root,...env}});
  assert.equal(r.status,expected,r.stderr);
  return (expected?r.stderr:r.stdout).trim();
 }
 assert.equal(run(['custom']),defaultLocale);
 assert.equal(run(['custom'],{LANG:'zh_CN.UTF-8'}),'zh-CN');
 assert.equal(run(['custom'],{LANG:'zh_HK.UTF-8',EXPECT:'zh-HK'}),'zh-HK');
 assert.equal(run(['custom'],{LANG:'zh_MO.UTF-8',EXPECT:'zh-HK'}),'zh-HK');
 assert.equal(run(['custom'],{LANG:'zh_TW.UTF-8',EXPECT:'zh-TW'}),'zh-TW');
 assert.equal(run(['custom'],{HERALD_LANG:'zh-Hant',EXPECT:'zh-TW'}),'zh-TW');
 assert.equal(run(['custom'],{LANG:'zh_CN.UTF-8',HERALD_LANG:'en'}),'en');
 assert.equal(run(['custom','--lang=zh-CN'],{HERALD_LANG:'en',EXPECT:'zh-CN'}),'zh-CN');
 assert.equal(run(['custom','--lang=zh-HK'],{HERALD_LANG:'en',EXPECT:'zh-HK'}),'zh-HK');
 assert.equal(run(['custom','--lang=zh-TW'],{HERALD_LANG:'en',EXPECT:'zh-TW'}),'zh-TW');
 assert.equal(run(['--lang','en','changelog'],{EXPECT:'en',LANG:'zh_CN.UTF-8'}),'en');
 assert.match(run(['help','--lang','zh-CN']),/自定义命令行/);
 assert.match(run(['--lang','en','help','ask']),/Send[s]? one request/);
 const helpHk=run(['help','--lang','zh-HK'],{EXPECT:'zh-HK'});
 const helpTw=run(['help','--lang','zh-TW'],{EXPECT:'zh-TW'});
 assert.match(helpHk,/自訂命令行軟件數據/);
 assert.match(helpHk,/项目用户/);
 assert.match(helpTw,/项目用户/);
 for(const lang of ['zh-HK','zh-TW']){
  const filename='文件夹/项目数据集-用户.txt';
  assert.ok(run(['--lang',lang,'put',join(root,filename)],{},1).endsWith(filename));
  assert.ok(run(['--lang',lang,'rm',filename]).endsWith(filename));
 }
 assert.match(helpHk,/密鑰/);
 assert.match(helpHk,/帳戶/);
 assert.match(helpHk,/檔案/);
 assert.match(helpHk,/登入/);
 assert.match(helpTw,/自訂命令列軟體資料/);
 assert.match(helpTw,/金鑰/);
 assert.match(helpTw,/帳號/);
 assert.match(helpTw,/檔案/);
 assert.match(helpTw,/登入/);
 assert.match(run(['help','admin'],{LANG:'zh_HK.UTF-8',EXPECT:'zh-HK'}),/用戶/);
 assert.match(run(['help','admin'],{LANG:'zh_TW.UTF-8',EXPECT:'zh-TW'}),/使用者/);
 assert.match(run(['--lang','zh-CN','status']),/已完成.*Mixed 内容/);
 assert.match(run(['--lang','en','status']),/done.*Mixed 内容/);
 for(const lang of ['en','zh-CN','zh-HK','zh-TW']){
  assert.deepEqual(JSON.parse(run(['--lang',lang,'status','abcd','--json'],{EXPECT:lang})),
   {id:'abcd',status:'complete',result:'Mixed 内容'});
 }
 assert.match(run(['--lang','zh-CN','status','--bad'],{},2),/未知选项/);
 assert.match(run(['--lang','zh-TW','status','--bad'],{},2),/未知選項/);
 assert.match(run(['--lang','unsupported','help'],{},2),/--lang/);
});

test('dashboard OAuth is independent of CLI sessions',async()=>{
 const {loginRoutes}=await import('../channels/cli/login.ts');
 const host=Fastify();
 loginRoutes(host,false);
 try {
  assert.ok(host.hasRoute({method:'GET',url:'/api/auth/feishu/start'}));
  assert.ok(host.hasRoute({method:'GET',url:'/api/auth/feishu/callback'}));
  assert.ok(!host.hasRoute({method:'POST',url:'/api/cli/login/start'}));
  const disabled=await host.inject('/api/auth/feishu/start?purpose=cli');
  assert.equal(disabled.statusCode,404);
  assert.equal(disabled.json().code,'CLI_DISABLED');
 } finally {await host.close();}
});
