// Local browser integration. Run with Chrome installed: node --test tests/web-shell.browser.mjs
// A production dashboard bundle, a local identity fixture and an empty team instance. No upstream accounts.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from 'vite';

test('owner enrollment → full-bleed portal → invitation → member navigation on desktop and mobile', async t => {
 const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
 const dir = mkdtempSync(join(tmpdir(), 'herald-web-'));
 let service, browser;
 t.after(async () => {
  await browser?.close();
  if (service && service.exitCode === null && service.signalCode === null) {
   service.kill();
   await once(service, 'exit');
  }
  rmSync(dir, {recursive: true, force: true});
 });
 const plugins = join(dir, 'plugins');
 const ext = join(plugins, 'portal');
 const second = join(plugins, 'notes');
 mkdirSync(join(second, 'web'), {recursive: true});
 writeFileSync(join(second, 'extension.json'), JSON.stringify({name:'notes', version:'1.0.0', herald:'>=0.2', requiresSdk:['web.chat-aside','web.conditional-slots'], description:'Test notes'}));
 writeFileSync(join(second, 'index.mjs'), "export default {state:()=>({})};");
 writeFileSync(join(second, 'web', 'index.tsx'), `
  import {lazy} from 'react';
  export default {slots:{
   chatAside:{
    visible: (state, {canWrite, threadId, spaceId, shared}) => {
     if (state.extensions.notes.hidden) throw new Error('visibility unavailable');
     return canWrite && (shared || (threadId === 'main' && spaceId === 'private'));
    },
    badge: (_, {shared}) => {
     if (!shared) throw new Error('count unavailable');
     return 2;
    },
    component:lazy(() => import('./Notes')),
   },
   overview: () => <span id="overview-slot">Ready</span>,
  }};
 `);
 writeFileSync(join(second, 'web', 'Notes.tsx'), `
  export default function Notes({threadId}) {
   if (window.breakNotes==='chunk') throw new TypeError('Failed to fetch dynamically imported module');
   if (window.breakNotes) throw new Error('private error details');
   return <input aria-label="Notes" defaultValue={threadId}/>;
  }
 `);
 mkdirSync(join(ext, 'web'), {recursive: true});
 for (const folder of ['channels', 'harnesses', 'prompts']) symlinkSync(resolve(folder), join(dir, folder), 'dir');
 writeFileSync(join(dir, 'key'), randomBytes(32), {mode: 0o600});
 writeFileSync(join(ext, 'extension.json'), JSON.stringify({name: 'portal', version: '1.0.0', herald: '>=0.2', description: 'Test portal'}));
 writeFileSync(join(ext, 'index.mjs'), `
  import {defineExtension, extensionText} from '@herald/sdk';
  export default defineExtension({
   locales: {en:{ready:'Connected'},'zh-CN':{ready:'已连接'}},
   stateForActor: actor => ({role:actor.role,ready:extensionText('portal','ready')}),
   publicAvatar: () => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
   authProviders: [{
    id: 'local', label: 'Local', enabled: () => true, startUrl: '/api/auth/local/start',
    routes(app, ctx) {
     app.get('/start', async (_req, reply) => {
      const subject = ctx.db.prepare('SELECT 1 FROM admin').get() ? 'second' : 'first';
      ctx.prepareIdentityClaim(reply, {subject});
      return reply.redirect('/');
     });
    }
   }]
  });
 `);
 writeFileSync(join(ext, 'web', 'index.tsx'), `
  import {defineWebExtension, useExtensionState, useExtensionText} from '@herald/sdk/web';
  export default defineWebExtension({
   locales: {en:{greeting:'Welcome'},'zh-CN':{greeting:'欢迎'}},
   slots: {
    chatAside: {
     visible: (state, {shared}) => !state.extensions.portal.hidden && (state.actor.role === 'owner' || shared),
     badge: (state, {shared}) => shared ? (state.actor.role === 'owner' ? 98 : 3) : 1,
     component: ({threadId,spaceId,canWrite,onClose}) =>
      <button id="panel" onClick={() => {onClose();onClose();}}>{threadId} / {spaceId} / {String(canWrite)}</button>,
    },
    sceneHeader: {
     visible: (state, {spaceId}) => state.actor.role === 'member' && spaceId === 'shared',
     component: ({spaceId}) => <span id="scene-slot">{spaceId}</span>,
    },
   },
   navOverrides: {rail: true, defaultPage: 'portal', rename: {portal: 'Portal'}},
   pages: [
    {id: 'portal', label: 'Home', fullBleed: true, component: ({id}) =>
     <div id="portal" data-id={id} style={{height:'100%'}}>{useExtensionState('portal').role}</div>},
    {id: 'regular', label: 'Regular', component: () => <p id="regular">{useExtensionText('portal')('greeting')} / {useExtensionState('portal').ready}</p>}
   ]
  });
 `);
 const original = process.env.HERALD_EXTENSIONS;
 try {
  process.env.HERALD_EXTENSIONS = plugins;
  await build({configFile: resolve('web/vite.config.ts'), logLevel: 'error', build: {outDir: join(dir, 'dist')}});
 } finally {
  if (original === undefined) delete process.env.HERALD_EXTENSIONS;
  else process.env.HERALD_EXTENSIONS = original;
 }
 let brokerPort = process.env.HERALD_TEST_BROKER_PORT;
 if (!brokerPort) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  brokerPort = String(probe.address().port);
  await new Promise(resolve => probe.close(resolve));
 }
 service = fork(resolve('core/main.ts'), [], {
  cwd: dir, env: {
   PATH: process.env.PATH, HOME: dir, HERALD_PORT: '0', HERALD_BROKER_HOST: '127.0.0.1', HERALD_BROKER_PORT: brokerPort,
   HERALD_EXTENSIONS: plugins, HERALD_KEY: join(dir, 'key'), HERALD_DATA: join(dir, 'data'),
   HERALD_CONFIG: join(dir, 'profile.json'), HERALD_PROFILE: JSON.stringify({mode: 'team', extensions: [], agent: {name: 'Test'}}),
   HERALD_OWNER_CLAIM_PROVIDERS: 'local', HERALD_TEAM_INVITE_PROVIDERS: 'local',
  },
 });
 const [{dashboardURL}] = await Promise.race([
  once(service, 'message', {signal: AbortSignal.timeout(15000)}),
  once(service, 'exit').then(([code]) => { throw Error('Dashboard exited at startup: ' + code); }),
 ]);
 browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome'});
 const page = await browser.newPage({locale:'zh-CN',viewport: {width: 1280, height: 800}});
 page.setDefaultTimeout(6000);
 await page.route('**/*', route => route.request().url().startsWith(dashboardURL + '/') ? route.continue() : route.abort());
 const click = name => page.getByRole('button', {name, exact: true}).click();
 // The notes chunk should only load when a readable chat first opens the panel.
 const ready=Promise.withResolvers();
 let loads=0;
 await page.route(dashboardURL+'/assets/Notes-*.js',async route=>{
  loads++;
  await ready.promise;
  await route.continue();
 });
 await page.goto(dashboardURL);
 await page.waitForFunction(() => document.querySelector('.login img')?.naturalWidth === 1);
 assert.equal((await page.request.get(dashboardURL + '/api/state')).status(), 401);
 const picker = page.locator('.language-picker select');
 await picker.selectOption('en');
 await page.waitForFunction(()=>document.documentElement.lang==='en');
 await page.reload();
 await page.locator('html[lang="en"] .login-card').waitFor();
 for (const locale of ['zh-HK','zh-TW','zh-CN']) {
  await picker.selectOption(locale);
  await page.locator('html[lang="'+locale+'"] .login-card').waitFor();
 }
 await click('Local');
 await click('取消并返回');
 await click('Local');
 await page.locator('input[name=token]').fill(readFileSync(join(dir, 'data/control/setup-token'), 'utf8').trim());
 await click('确认认领');
 await page.waitForSelector('#portal');
 assert.equal(await page.locator('#portal').textContent(), 'owner');
 await page.waitForFunction(() => document.querySelector('.sidebar img')?.naturalWidth === 1);
 assert.deepEqual(await page.locator('#portal').boundingBox(), {x: 70, y: 0, width: 1210, height: 800});
 await click('展开侧栏');
 assert.ok((await page.locator('#portal').boundingBox()).x > 200);
 await click('收起侧栏');
 assert.equal(await page.getByRole('button', {name: 'Portal'}).getAttribute('aria-current'), 'page');
 await click('Regular');
 await page.waitForSelector('#regular');
 assert.ok((await page.locator('#regular').boundingBox()).y > 0);
 const regular = page.locator('#regular');
 await page.getByText('欢迎 / 已连接').waitFor();
 await click('语言');
 const localePicker=page.locator('select[name=locale]');
 await localePicker.waitFor();
 if(await page.evaluate(()=>CSS.supports('appearance: base-select')&&'HTMLSelectedContentElement' in window)){
  assert.equal(await localePicker.evaluate(el=>getComputedStyle(el).appearance),'base-select');
  await localePicker.click();
  await page.locator('select[name=locale]:open').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(),1);
  assert.equal(await localePicker.evaluate(el=>el.matches(':open')),false);
  await localePicker.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await localePicker.inputValue(),'en');
  assert.equal(await localePicker.locator('selectedcontent').textContent(),'English');
 }else await localePicker.selectOption('en');
 await page.locator('select[name=replyLocale]').selectOption('zh-CN');
 await click('保存');
 await page.getByText('Welcome / Connected').waitFor();
 assert.equal(await page.locator('html').getAttribute('lang'),'en');
 await page.reload();
 await page.getByText('Welcome / Connected').waitFor();
 assert.equal(await regular.textContent(),'Welcome / Connected');
 assert.equal((await (await page.request.get(dashboardURL+'/api/auth/status')).json()).replyLocale,'zh-CN');
 // Changes must also invalidate localized server metadata cached before the switch.
 await page.goto(dashboardURL+'/#/overview');
 await page.getByRole('button',{name:'Overview',exact:true}).waitFor();
 await page.locator('#overview-slot').waitFor();
 assert.equal(loads,0);
 const dashboard=await (await page.request.get(dashboardURL+'/api/state')).json();
 assert.equal(dashboard.locale,'en');
 assert.doesNotMatch(dashboard.connections?.private?.claude?.detail||'',/\p{Script=Han}/u);
 await page.goto(dashboardURL+'/#/unknown/should-not-reach-a-plugin');
 await page.waitForSelector('#portal');
 assert.equal(await page.locator('#portal').getAttribute('data-id'),null);
 await page.goto(dashboardURL+'/#/unknown/%broken');
 await page.reload();
 await page.waitForSelector('#portal');
 assert.equal(await page.locator('#portal').getAttribute('data-id'),null);
 await page.goto(dashboardURL+'/#/tasks');
 await click('New task');
 const taskEndpoint=dashboardURL+'/api/tasks';
 await page.route(taskEndpoint,route=>route.request().method()==='POST'?route.fulfill({json:{ok:true}}):route.continue());
 const dialog=page.getByRole('dialog');
 await dialog.locator('input[name=title]').fill('One-off task');
 await dialog.locator('textarea[name=prompt]').fill('Check a draft');
 await dialog.locator('input[name=silent]').check();
 const submitted=page.waitForRequest(req=>req.method()==='POST'&&req.url()===taskEndpoint);
 await dialog.getByRole('button',{name:'Submit task'}).click();
 assert.equal((await submitted).postDataJSON().silent,true);
 await dialog.waitFor({state:'hidden'});
 await page.unroute(taskEndpoint);
 await page.goto(dashboardURL+'/#/settings/account');
 const search=page.getByRole('searchbox',{name:'Search settings'});
 const checkSearch=async()=>{
  await search.fill('A long settings query '.repeat(15));
  const fits=await search.evaluate(el=>{
   const input=el.getBoundingClientRect(), frame=el.parentElement.getBoundingClientRect();
   const clear=el.parentElement.querySelector('button').getBoundingClientRect();
   return input.top>=frame.top&&input.bottom<=frame.bottom&&input.width<=frame.width&&
    clear.right<=input.right&&clear.left>=input.right-parseFloat(getComputedStyle(el).paddingRight);
  });
  assert.ok(fits,'settings search and clear button fit the navigation');
  await page.locator('.st-search-clear').click();
  assert.equal(await search.inputValue(),'');
  assert.equal(await search.evaluate(el=>el===document.activeElement),true);
 };
 await checkSearch();
 await page.setViewportSize({width:350,height:680});
 await page.locator('.st-mobile-toggle').click();
 await checkSearch();
 await page.locator('.st-scrim').click({position:{x:335,y:220}});
 await page.setViewportSize({width:1280,height:800});
 const completion=page.locator('input[name=dashboardCompleteNotice]');
 assert.equal(await completion.isChecked(),true);
 assert.equal(await page.getByRole('button',{name:'Save preferences'}).isDisabled(),true);
 await completion.uncheck();
 const saved=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith('/api/preferences'));
 await click('Save preferences');
 const response=await saved;
 assert.deepEqual(response.request().postDataJSON(),{dashboardCompleteNotice:false});
 assert.ok(response.ok());
 await page.reload();
 assert.equal(await completion.isChecked(),false);
 assert.equal((await (await page.request.get(dashboardURL+'/api/state')).json()).preferences.dashboardCompleteNotice,false);
 await page.goto(dashboardURL+'/#/tasks');
 await click('New task');
 await page.getByRole('dialog').waitFor();
 assert.equal(await page.locator('input[name=silent]').count(),0);
 await page.getByRole('dialog').getByRole('button',{name:'Cancel',exact:true}).click();
 await exerciseMcpSources(page,dashboardURL);
 const create = async (path, data) => {
  const r = await page.request.post(dashboardURL+'/api/'+path, {headers:{Origin:dashboardURL},data});
  assert.equal(r.status(),200,path);
  return r.json();
 };
 const {id:spaceId} = await create('spaces',{name:'Lab',platform:'feishu'});
 const {id:threadId} = await create('chat/threads',{title:'Planning',spaceId,shared:true});
 // Isolate only the burst fixture. A live initial SSE acknowledgement can arrive between injected events.
 await page.evaluate(id => {
  const Native = window.EventSource;
  window.EventSource = class extends EventTarget {
   constructor(url, options) {
    super();
    if (url !== '/api/chat/threads/'+id+'/stream') return new Native(url, options);
    window.chatStream = this;
   }
   close() { if (window.chatStream === this) window.chatStream = null; }
  };
 },threadId);
 await page.goto(dashboardURL+'/#/chat');
 const panel = page.locator('#panel');
 const toggle = page.locator('.chat-header button[aria-expanded]');
 await panel.filter({hasText:'main / private / true'}).waitFor();
 const notes = page.getByRole('textbox',{name:'Notes'});
 await page.getByText('Loading extension…').waitFor();
 await page.locator('.chat-composer textarea').fill('Keep this draft');
 ready.resolve();
 await notes.fill('Local draft');
 assert.equal(loads,1);
 await page.evaluate(()=>{window.breakNotes=true;});
 await page.locator('.chat-thread-item').getByText('Planning').click();
 await panel.filter({hasText:threadId+' / '+spaceId+' / true'}).waitFor();
 const failure = page.locator('#chat-aside [role=alert]');
 await failure.filter({hasText:'Unable to display notes'}).waitFor();
 assert.doesNotMatch(await failure.innerText(),/private error details/);
 await page.evaluate(()=>{window.breakNotes='chunk';});
 await failure.getByRole('button',{name:'Retry'}).click();
 const reload = failure.getByRole('button',{name:'Reload page'});
 await reload.waitFor();
 page.once('dialog',dialog=>dialog.dismiss());
 await reload.click();
 await page.evaluate(()=>{window.breakNotes=false;});
 await toggle.click();
 await toggle.click();
 await notes.waitFor();
 await page.evaluate(()=>{window.breakNotes=true;});
 await toggle.click();
 await toggle.click();
 await failure.waitFor();
 await page.evaluate(()=>{window.breakNotes=false;});
 await failure.getByRole('button',{name:'Retry'}).click();
 assert.equal(await notes.inputValue(),threadId);
 await exerciseChatRefresh(page,threadId,panel);
 await panel.click();
 await page.getByRole('button',{name:'Open chat panel'}).waitFor();
 assert.ok(await toggle.evaluate(el=>el===document.activeElement));
 assert.equal(await toggle.innerText(),'99+');
 assert.equal(await toggle.getAttribute('aria-description'),'Pending items (99+)');
 await page.reload();
 await page.getByRole('button',{name:'Open chat panel'}).waitFor();
 assert.equal(await panel.count(),0);
 assert.equal(await toggle.innerText(),'1');
 assert.equal(loads,1);
 // Hidden or throwing predicates with active server extensions must leave no empty drawer.
 await page.route(dashboardURL+'/api/state',async route=>{
  const response = await route.fetch();
  await route.fulfill({response,json:{...await response.json(),extensions:{notes:{hidden:true},portal:{hidden:true}}}});
 });
 await page.reload();
 await page.locator('.chat-thread-item.active').waitFor();
 await page.locator('.chat-empty').waitFor();
 assert.equal(await toggle.count(),0);
 assert.equal(await page.locator('#chat-aside').count(),0);
 await page.unroute(dashboardURL+'/api/state');
 // An extension present in the bundle can be absent from the current session.
 await page.route(dashboardURL+'/api/state',async route=>{
  const response = await route.fetch();
  await route.fulfill({response,json:{...await response.json(),extensions:{}}});
 });
 await page.reload();
 await page.locator('.chat-thread-item.active').waitFor();
 await page.locator('.chat-empty').waitFor();
 assert.equal(await toggle.count(),0);
 assert.equal(await page.locator('#chat-aside').count(),0);
 await page.unroute(dashboardURL+'/api/state');
 await page.reload();
 await page.getByRole('button',{name:'Open chat panel'}).waitFor();
 await page.goto(dashboardURL+'/#/regular');
 await page.getByText('Welcome / Connected').waitFor();
 await click('Language');
 await page.locator('select[name=locale]').selectOption('zh-CN');
 await click('Save');
 await page.getByText('欢迎 / 已连接').waitFor();
 await click('成员管理');
 await click('邀请外部账号');
 await page.locator('input[name=displayName]').fill('Second');
 await page.locator('select[name=space-shared]').selectOption('viewer');
 await page.locator('select[name=space-'+spaceId+']').selectOption('viewer');
 await click('生成邀请码');
 const invitation = await page.locator('input[readonly]').inputValue();
 await click('完成');
 await click('语言');
 await page.locator('select[name=locale]').selectOption('en');
 await click('保存');
 await click('Sign out');
 await click('Local · 可接受邀请');
 await page.locator('input[name=token]').fill(invitation);
 await click('接受邀请');
 await page.waitForSelector('#portal');
 assert.equal(await page.locator('#portal').textContent(), 'member');
 const member = await (await page.request.get(dashboardURL+'/api/auth/status')).json();
 assert.equal(member.preference,null);
 assert.equal(member.replyLocale,null);
 assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN');
 assert.equal(await page.getByRole('button', {name: '成员管理'}).count(), 0);
 assert.equal(await page.getByRole('navigation', {name: '工作空间'}).getByRole('button').count(), 2);
 await page.goto(dashboardURL+'/#/chat');
 await page.locator('.chat-empty').getByText(/Planning/).waitFor();
 assert.equal(await toggle.count(),0);
 await page.locator('.chat-thread-item').getByText('Planning').click();
 await page.getByText('当前对话只读').waitFor();
 await panel.filter({hasText:threadId+' / '+spaceId+' / false'}).waitFor();
 assert.equal(await notes.count(),0);
 await page.setViewportSize({width:1080,height:800});
 await toggle.filter({hasText:'3'}).waitFor();
 assert.equal(await toggle.getAttribute('aria-description'),'待处理 3 项');
 await click('展开对话面板');
 const drawer = page.getByRole('dialog',{name:'对话面板'});
 await drawer.waitFor();
 assert.ok(await drawer.evaluate(el=>el.contains(document.activeElement)));
 await page.keyboard.press('Escape');
 await drawer.waitFor({state:'detached'});
 assert.ok(await toggle.evaluate(el=>el===document.activeElement));
 await page.setViewportSize({width:390,height:844});
 await click('展开对话面板');
 await drawer.getByRole('button',{name:'收起对话面板'}).click();
 await click('展开对话面板');
 await page.mouse.click(10,80);
 await drawer.waitFor({state:'detached'});
 await page.setViewportSize({width:1280,height:800});
 await panel.waitFor();
 await click('Portal');
 await page.waitForSelector('#portal');
 await page.setViewportSize({width: 390, height: 844});
 const mobile = await page.locator('#portal').boundingBox();
 assert.equal(mobile.width, 390);
 assert.equal(mobile.height + mobile.y, 844);
 await click('菜单');
 await page.getByRole('navigation', {name: '工作空间'}).waitFor();
 assert.ok((await page.locator('.sidebar').boundingBox()).width > 200);
 await click('共同知识');
 await page.waitForURL('**/#/scene/shared');
 await page.locator('#scene-slot').filter({hasText:'shared'}).waitFor();
});

async function exerciseChatRefresh(page,threadId,panel) {
 const pattern = '**/api/chat/threads/'+threadId+'/messages';
 const stream = page.locator('.chat-stream');
 const emit = async (count=1) => page.evaluate(n => {
  for (let i=0;i<n;i++) window.chatStream.dispatchEvent(new MessageEvent('update',{data:'{"kinds":["tasks"]}'}));
 },count);
 const responses = [];
 const push = () => {
  const gate = Promise.withResolvers();
  responses.push(gate);
  return gate;
 };
 const calls = [];
 const fixture = (text, length=24) => ({json:{threadId,messages:Array.from({length},(_,i)=>({
  id:'turn-'+i,spaceId:'private',status:'complete',created:'2026-01-01T00:00:00Z',
  userMessages:[{text:i===0?text:'Turn '+i,images:[]}],
 }))}});
 const first = push();
 const second = push();
 const trailing = push();
 const denied = push();
 const handler = async route=>{
  const gate=responses.shift();
  calls.push(route);
  if (!gate) return route.continue();
  await route.fulfill(await gate.promise);
 };
 await page.route(pattern,handler);
 const requested = () => page.waitForRequest(pattern);
 const update = async n => {
  const next=requested();
  await emit(n);
  await next;
 };
 await update(1);
 const planning=page.locator('.chat-thread-item').getByText('Planning');
 await page.locator('.chat-thread-item:not(.active) .chat-thread-name').first().click();
 await panel.filter({hasText:'main / private'}).waitFor();
 assert.equal(await page.locator('.chat-composer textarea').inputValue(),'Keep this draft');
 const next=requested();
 await planning.click();
 await next;
 assert.equal(await panel.count(),0);
 const stale=page.waitForResponse(pattern);
 first.resolve(fixture('Old response'));
 await stale;
 await emit(12);
 const last=requested();
 second.resolve(fixture('Current response'));
 await last;
 await stream.getByText('Current response').waitFor();
 assert.equal(await stream.getByText('Old response').count(),0);
 assert.ok(await stream.evaluate(el=>el.scrollTop>0));
 await stream.evaluate(el=>{ el.scrollTop=0; el.dispatchEvent(new Event('scroll')); });
 trailing.resolve(fixture('Edited text'));
 await stream.getByText('Edited text').waitFor();
 assert.equal(await stream.evaluate(el=>el.scrollTop),0);
 assert.equal(calls.length,3);
 await update(1);
 denied.resolve({status:403,json:{error:'Access revoked'}});
 await page.getByText('Access revoked').waitFor();
 assert.equal(await stream.getByText('Edited text').count(),0);
 assert.equal(await page.locator('.chat-composer').count(),0);
 assert.equal(await panel.count(),0);
 await page.unroute(pattern,handler);
 await stream.getByRole('button',{name:'Retry'}).click();
 await panel.filter({hasText:threadId}).waitFor();
}

async function exerciseMcpSources(page,dashboardURL) {
 await page.goto(dashboardURL+'/#/settings/mcp');
 await page.getByRole('button',{name:'Add MCP server'}).click();
 const dialog = page.getByRole('dialog');
 await dialog.getByPlaceholder('context7',{exact:true}).fill('desk');
 await dialog.getByPlaceholder('https://mcp.example.com/mcp').fill('https://desk.example.com/mcp');
 await dialog.getByRole('checkbox',{name:'Members',exact:true}).check();
 await dialog.getByRole('checkbox',{name:'Owner'}).uncheck();
 const group = dialog.getByRole('group',{name:'Request sources'});
 for (const checkbox of await group.getByRole('checkbox').all()) await checkbox.uncheck();
 const save = dialog.getByRole('button',{name:'Save',exact:true});
 assert.ok(await save.isDisabled());
 await dialog.locator('input[name=hookIds]').fill('desk:west');
 await save.click();
 await page.getByText('Sources · hook:desk:west').waitFor();
 const servers = (await (await page.request.get(dashboardURL+'/api/mcp')).json()).servers;
 const service = servers.find(s => s.name === 'desk');
 assert.deepEqual(service.audience,['member']);
 assert.deepEqual(service.sources,['hook:desk:west']);
}
