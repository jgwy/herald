import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import Fastify from 'fastify';
import {build} from 'vite';

const root=mkdtempSync(join(tmpdir(),'external-portal-'));
const plugins=join(root,'extensions');
const portal=join(plugins,'team-portal');
const consumer=join(plugins,'report');
const sdk=(...args)=>execFileSync(process.execPath,['scripts/sdk.mjs',...args],{encoding:'utf8',stdio:'pipe'});
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_DATA=join(root,'data');
process.env.HERALD_PROFILE=JSON.stringify({agent:{name:'Helper'},owner:{name:'Owner'},extensions:[]});
process.env.HERALD_EXTENSIONS=plugins;
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db}=await import('../core/store.ts');
const {loadExtensions,mountRoutes,startExtensions,stopExtensions}=await import('../core/extensions.ts');
const app=Fastify();
after(async()=>{
 await app.close();
 await stopExtensions();
 db.close();
 rmSync(root,{recursive:true,force:true});
});

test('symlinked checkout → typecheck → same SDK registry → restricted routes → dashboard bundle',async()=>{
 // A shell keeps its logical PWD when entering through a symlink, including /tmp on macOS.
 const checkout=join(root,'checkout');
 symlinkSync(process.cwd(),checkout,'junction');
 execFileSync(process.execPath,['scripts/sdk.mjs','init',portal],{cwd:checkout,env:{...process.env,PWD:checkout}});
 assert.match(sdk('check',portal),/SDK check: OK/);
 // Exercise the archive as a downstream checkout would. Reuse the host's installed
 // dependencies, but resolve SDK types only from the unpacked package.
 const modules=join(portal,'node_modules');
 const dest=join(modules,'@herald','sdk');
 mkdirSync(dest,{recursive:true});
 const pkg=JSON.parse(readFileSync(join(portal,'package.json'),'utf8'));
 const hostPackage=JSON.parse(readFileSync('package.json','utf8'));
 assert.deepEqual(pkg.engines,hostPackage.engines);
 assert.equal(pkg.packageManager,hostPackage.packageManager);
 const archive=join(portal,pkg.devDependencies['@herald/sdk'].slice(5));
 execFileSync('tar',['-xzf',archive,'-C',dest,'--strip-components=1']);
 assert.deepEqual(JSON.parse(readFileSync(join(dest,'package.json'),'utf8')).engines,hostPackage.engines);
 for(const dep of ['@types','fastify','react','zod']) symlinkSync(join(process.cwd(),'node_modules',dep),join(modules,dep),'dir');
 writeFileSync(join(portal,'card-test.ts'),`
  import {enqueue,closeCards,supportsCard} from '@herald/sdk/messaging';
  import {decisions,type DecisionInput} from '@herald/sdk/tasks';
  import {
   hookOrigin,
   runReadOnlyContainer,
   buildReadOnlyContainerArgs,
   createScopedHttpProxy,
   createExtensionStore,
   recordExtensionAudit,
   type Actor,
   type ExtensionMcpServer,
   type ExtensionTool,
   type SdkFeature,
   type ReadOnlyContainerOptions,
   type ScopedHttpProxyOptions,
   type ExtensionStore,
   type ExtensionAuditOptions,
  } from '@herald/sdk';
  export const required: SdkFeature[] = ['web.chat-aside','web.settings-tabs','channel.supersede','channel.close','hooks.tools','team.decisions','mcp.sources','web.conditional-slots','sdk.containers','sdk.scoped-proxy','sdk.storage','web.shell-primitives'];
  export const containerCheck = (opts: ReadOnlyContainerOptions) => ({
   built: buildReadOnlyContainerArgs(opts),
   run: () => runReadOnlyContainer(opts),
  });
  export const proxyCheck = (opts: ScopedHttpProxyOptions) => createScopedHttpProxy(opts);
  export const storeCheck = (): ExtensionStore => createExtensionStore('team-portal');
  export const auditCheck = (opts: ExtensionAuditOptions) => recordExtensionAudit('team-portal', opts);
  export const hook = hookOrigin('desk',{id:'sender'},'event','west');
  export const server:ExtensionMcpServer = {name:'docs',command:'node',audience:['member'],sources:['hook:desk:west']};
  export const tool:ExtensionTool = {hookOnly:true,description:'Acknowledge',inputSchema:{type:'object'},run:async w=>w.task_id};
  export const submit = (actor:Actor,value:DecisionInput)=>decisions.submit(actor,value).decidedAt;
  export const pending = (actor:Actor)=>decisions.list(actor).items.map(row=>decisions.get(actor,row));
  export const expire = (id:string) => closeCards({origin:{platform:'chat',configSpace:'a',appId:'bot',senderId:'u',chatId:'x',isPrivate:true},issuer:'calendar',outboxIds:[id],state:'expired'});
  export const notify = (origin: {platform:string}) => supportsCard(origin.platform,'supersede') &&
   enqueue(origin,'Choose',{cardIssuer:'calendar',rich:{
    title:'Choose',supersedeKey:'meeting',buttons:[{label:'Tomorrow',reply:'Tomorrow'}],
   }});
 `);
 const driver=join(portal,'web','type-test.tsx');
 writeFileSync(driver, `
  import type {} from '../card-test';
  import {instanceShmDir} from '@herald/sdk/driver';
  import {
   defineWebExtension,
   t,
   useHeraldState,
   useHeraldApi,
   useHeraldRoute,
   useHeraldLocale,
   type ExtensionSettingsTab,
   type ExtensionNavFilter,
   type NavEntry,
   type ShellRenderProps,
   type SettingsNavGroupId,
  } from '@herald/sdk/web';
  export const temp=()=>instanceShmDir();
  const CustomShell = ({route, navigate, content, defaultShell}: ShellRenderProps) => {
   const {state, loading, refresh} = useHeraldState();
   const api = useHeraldApi();
   const liveRoute = useHeraldRoute();
   const locale = useHeraldLocale();
   if (loading || route.page === 'settings') return <>{defaultShell()}</>;
   return <div data-locale={locale} data-page={liveRoute.page} data-tasks={state.tasks.length} onClick={() => { void api.state(); void refresh(); navigate('overview'); }}>{content}</div>;
  };
  export const navFilter: ExtensionNavFilter = (items: readonly NavEntry[]) => items.filter(i => i.id !== 'spaces');
  const settingsGroup: SettingsNavGroupId = 'system';
  const SettingsTabIcon = ({size = 15}: {size?: number}) => <span data-size={size} />;
  export const settingsTab: ExtensionSettingsTab = {
   id: 'portal-config',
   label: 'Portal',
   icon: SettingsTabIcon,
   group: settingsGroup,
   order: 20,
   keywords: 'portal config',
   visible: state => Boolean(state.actor?.adminView),
   component: () => <div>{t('Settings','设置')}</div>,
  };
  export const conditional = defineWebExtension({
   settingsTabs: [settingsTab],
   navFilter,
   shell: CustomShell,
   slots:{chatAside:{visible:(state,ctx)=>!ctx.shared && !!state.actor,badge:state=>state.questions?.length||0,
    component:({threadId,onClose})=><button onClick={onClose}>{threadId}</button>}}
  });
  export default defineWebExtension({
   slots:{chatAside:({threadId,spaceId,canWrite,onClose})=>
    <button type="button" disabled={!canWrite} onClick={onClose}>{t('Done','完成')} {spaceId} / {threadId}</button>}
  });
 `);
 execFileSync('node_modules/.bin/tsc',['-p',portal,'--skipLibCheck','false'],{encoding:'utf8'});
 mkdirSync(consumer);
 writeFileSync(join(consumer,'extension.json'),JSON.stringify({name:'report',description:'Second plugin',version:'1.0.0',herald:'>=0.2'}));
 writeFileSync(join(consumer,'index.mjs'),`
  import {defineExtension,requireService,requireRole} from '#herald/sdk';
  export default defineExtension({
   routes(app) {
    app.get('/api/report', async req => requireService('team-portal','summary','^1.0').summary(requireRole(req,['member'])));
   }
  });
 `);
 const plugins = await loadExtensions();
 assert.deepEqual(plugins.map(e=>e.name).sort(),['report','team-portal']);
 const host = await import('../core/sdk.ts');
 host.db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES('member','Member','member',?,?)").run(host.now(),host.now());
 host.db.prepare("INSERT INTO space_members VALUES('shared','member','member',?)").run(host.now());
 // Keep the published import surface available for existing component checkouts.
 for (const key of ['teamContext','bindChannelMember','teamTasks','webChat','supportsSdk','hookLimits','executionProfiles',
   'savePersonalSkill','readPersonalSkill','listPersonalSkills','removePersonalSkill','effectiveCacheTtlMs','INSTANCE_TAG','instanceShmDir','listeners','resolvedAgentName','personalOnboarded','registerTaskRole',
   'can','disclosable','redact','taint','ownerInbox','ownerReleased','notifyOwner','ownerDestination','kick',
   'buildReadOnlyContainerArgs','runReadOnlyContainer','createScopedHttpProxy','createExtensionStore','recordExtensionAudit']) {
  assert.ok(Object.hasOwn(host,key),key);
 }
 app.addHook('onRequest',async req=>{
  if (req.headers['x-fixture']) host.setActor(req,{role:'member',userId:'member',spaces:['shared'],isOwner:false});
 });
 mountRoutes(app);
 await startExtensions();
 assert.equal((await app.inject({url:'/api/report'})).statusCode,401);
 for(const url of ['/api/report','/api/team-portal/summary']){
  const result=await app.inject({url,headers:{'x-fixture':'member'}});
  assert.deepEqual(result.json(),{spaces:1});
 }
 assert.equal(host.getService('team-portal','summary','^2.0'),undefined);
 assert.throws(()=>host.requireService('team-portal','missing','*'),{statusCode:503});
 assert.deepEqual(host.listServices(),[{provider:'team-portal',name:'summary',version:'1.0.0'}]);
 for(const spaces of [[],['shared']]){
  const scope=host.taskVisibility({role:'owner',isOwner:true,userId:'owner',spaces});
  assert.notEqual(scope.sql,'1');
  assert.deepEqual(scope.params,spaces);
 }
 const workspace = () => app.inject({url:'/api/team-portal/workspace', headers:{'x-fixture':'member'}});
 assert.deepEqual((await workspace()).json(),{sharedSpaces:[], conversations:[], active:[]});
 host.db.prepare("UPDATE users SET status='disabled' WHERE id='member'").run();
 assert.equal((await workspace()).statusCode,403);
 const bundle=await build({configFile:resolve('web/vite.config.ts'),logLevel:'error',build:{write:false,minify:false}});
 assert.ok(bundle.output.some(chunk=>chunk.type==='chunk'&&chunk.code.includes('Visible spaces:')));
});

test('SDK check rejects incompatible versions and invalid precompiled entrypoints without executing them',()=>{
 const file=join(consumer,'extension.json');
 const manifest=JSON.parse(readFileSync(file,'utf8'));
 const info=JSON.parse(sdk('features'));
 assert.ok(info.features.includes('chat.shared'));
 assert.ok(info.features.includes('web.settings-tabs'));
 assert.ok(info.features.includes('sdk.containers'));
 assert.ok(info.features.includes('sdk.scoped-proxy'));
 assert.ok(info.features.includes('sdk.storage'));
 assert.ok(info.features.includes('web.shell-primitives'));
 assert.equal(info.formats.componentManifest,'0.0.1');
 assert.deepEqual(JSON.parse(sdk('doctor')).formats,info.formats);
 writeFileSync(file,JSON.stringify({...manifest,schemaVersion:'9.0.0'}));
 assert.throws(()=>sdk('check',consumer),e=>String(e.stderr).includes('schemaVersion'));
 writeFileSync(file,JSON.stringify({...manifest,requiresSdk:['nonexistent.required']}));
 assert.throws(()=>sdk('check',consumer),e=>String(e.stderr).includes('nonexistent.required'));
 writeFileSync(file,JSON.stringify({...manifest,herald:'^9.0.0'}));
 assert.throws(()=>sdk('check',consumer),e=>String(e.stderr).includes('9.0.0'));
 writeFileSync(file,JSON.stringify(manifest));
 writeFileSync(join(consumer,'index.mjs'),'export default {');
 assert.throws(()=>sdk('check',consumer),e=>e.status!==0);
});

test('standalone typed entry points work without a parent package scope',async()=>{
 const dir=join(root,'independent');
 mkdirSync(dir);
 writeFileSync(join(dir,'extension.json'),JSON.stringify({name:'independent',version:'1.0.0',description:'Standalone',herald:'>=0.2'}));
 writeFileSync(join(dir,'index.ts'),`
  import {defineExtension, type Actor} from '@herald/sdk';
  const view = (user: Actor) => ({role:user.role});
  export default defineExtension({stateForActor:view});
 `);
 assert.match(sdk('check',dir),/SDK check: OK/);
 const {readExtension}=await import('../core/extension-loader.ts');
 const extension=await readExtension(dir);
 assert.deepEqual(extension.stateForActor({role:'member'}),{role:'member'});
});

test('external host harness is discovered and its driver can resolve the lightweight SDK',async()=>{
 const directory=join(root,'runners','sample-driver');
 mkdirSync(join(directory,'web'),{recursive:true});
 writeFileSync(join(directory,'harness.json'),JSON.stringify({name:'sample-driver',description:'Driver',version:'1.0.0',herald:'>=0.2.1',requiresSdk:['harness.driver']}));
 writeFileSync(join(directory,'harness.ts'),`
  import {defineHarness} from '@herald/sdk';
  export default defineHarness({
   id:'sample-driver',label:'Sample',ready:()=>({ok:true}),hasSession:()=>false,
   launch:{where:'host',driver:import.meta.dirname+'/driver.mjs'},
  });
 `);
 writeFileSync(join(directory,'web/index.tsx'),`
  import {defineWebExtension} from '@herald/sdk/web';
  export default defineWebExtension({connectors:{sample:()=> <span>External driver settings</span>}});
 `);
 writeFileSync(join(directory,'driver.mjs'),`
  import {root,instanceShmDir} from '@herald/sdk/driver';
  import {statSync} from 'node:fs';
  const dir=instanceShmDir();
  if (!root || dir!==instanceShmDir() || statSync(dir).mode & 0o077) process.exit(2);
  console.log('driver initialized');
 `);
 process.env.HERALD_HARNESSES=join(root,'runners');
 const {harnessDirs}=await import('../core/extension-paths.ts');
 assert.throws(()=>harnessDirs(['/host/sample-driver'],directory,''),/duplicate/);
 assert.deepEqual(harnessDirs(['/host/sample-driver'],directory,'sample-driver'),[directory]);
 const invalid=join(directory,'login.mjs');
 writeFileSync(invalid,'export const broken = ;');
 assert.throws(()=>sdk('check-harness',directory),err=>err.status!==0);
 rmSync(invalid);
 assert.match(sdk('check-harness',process.env.HERALD_HARNESSES),/SDK check: OK/);
 const {loadHarnesses,harnessOf}=await import('../core/harness.ts');
 await loadHarnesses();
 const harness=harnessOf('sample-driver');
 assert.equal(harness.dir,directory);
 assert.match(execFileSync(process.execPath,['--import',resolve('core/sdk/register.ts'),harness.launch.driver],
  {encoding:'utf8',cwd:directory}),/driver initialized/);
 const bundle=await build({configFile:resolve('web/vite.config.ts'),logLevel:'error',build:{write:false,minify:false}});
 assert.ok(bundle.output.some(chunk=>chunk.type==='chunk' && chunk.code.includes('External driver settings')));
});

test('SDK builds only declared CLI scripts and preserves command visibility',async()=>{
 const source=join(root,'commands');
 const built=join(source,'dist','commands');
 const manifest=assets=>writeFileSync(join(source,'extension.json'),JSON.stringify({
  name:'commands',version:'1.0.0',herald:'>=0.2',description:'CLI commands',cliTier:'friend',assets,
 }));
 mkdirSync(source);
 writeFileSync(join(source,'index.mjs'),'export default {};');
 const shared='commands.report = {summary:"Report"};';
 const owner='commands.manage = {tier:"owner"};';
 writeFileSync(join(source,'cli.mjs'),shared);
 writeFileSync(join(source,'cli.owner.mjs'),owner);
 manifest(['cli.mjs']);
 sdk('build',source);
 assert.equal(readFileSync(join(built,'cli.mjs'),'utf8'),shared);
 assert.equal(existsSync(join(built,'cli.owner.mjs')),false);
 rmSync(built,{recursive:true});
 writeFileSync(join(source,'cli.extra.mjs'),owner);
 manifest(['cli.extra.mjs']);
 assert.throws(()=>sdk('check',source));
 manifest(['cli.mjs','cli.owner.mjs']);
 writeFileSync(join(source,'cli.owner.mjs'),'export default {};');
 assert.throws(()=>sdk('check',source),err=>String(err.stderr).includes('cli.owner.mjs'));
 rmSync(join(source,'cli.owner.mjs'));
 symlinkSync(join(source,'cli.extra.mjs'),join(source,'cli.owner.mjs'));
 assert.throws(()=>sdk('build',source));
 rmSync(join(source,'cli.owner.mjs'));
 writeFileSync(join(source,'cli.owner.mjs'),owner);
 sdk('build',source);
 const {extensions,readExtension,cliScripts}=await import('../core/extensions.ts');
 extensions.push(await readExtension(built));
 try {
  assert.deepEqual(cliScripts('owner').slice(-2),[shared,owner]);
  assert.equal(cliScripts('friend').at(-1),shared);
  assert.ok(!cliScripts('friend').includes(owner));
  assert.deepEqual(cliScripts('visitor'),[]);
 } finally { extensions.pop(); }
});

test('installed toolkit scaffolds, checks, tests and builds an extension outside the host',async()=>{
 const dir=join(root,'toolkit');
 const dev=join(dir,'node_modules','@herald','dev');
 const version=JSON.parse(readFileSync('package.json','utf8')).version;
 sdk('pack',dir);
 mkdirSync(dev,{recursive:true});
 execFileSync('tar',['-xzf',join(dir,'herald-dev-'+version+'.tgz'),'-C',dev,'--strip-components=1']);
 // Supply only the declared package dependencies, with no host source checkout.
 const pkg=JSON.parse(readFileSync(join(dev,'package.json'),'utf8'));
 assert.equal(pkg.name,'@herald/dev');
 for(const id of Object.keys(pkg.dependencies)){
  if(id.startsWith('@'))mkdirSync(join(dir,'node_modules',id.split('/')[0]),{recursive:true});
  symlinkSync(resolve('node_modules',id),join(dir,'node_modules',id),'dir');
 }
 const cli=join(dev,pkg.bin['herald-dev']);
 const run=(...args)=>execFileSync(process.execPath,[cli,...args],{cwd:dir,encoding:'utf8',stdio:'pipe'});
 assert.equal(JSON.parse(run('doctor')).mode,'standalone');
 assert.deepEqual(JSON.parse(run('features')),JSON.parse(sdk('features')));
 const source=join(dir,'packages','reader');
 run('init',source);
 writeFileSync(join(source,'subpaths.ts'),`
  import {teamTasks,decisions} from '@herald/sdk/tasks';
  import {closeCards} from '@herald/sdk/messaging';
  export const actions={teamTasks,decisions,closeCards};
 `);
 writeFileSync(join(source,'tests','fixture.test.mjs'),`
  import {test} from 'node:test';
  import assert from 'node:assert/strict';
  import {fixtureActor,withTestInstance} from '@herald/dev/testing';
  import {existsSync} from 'node:fs';
  test('fixture',async()=>{
   const actor=fixtureActor({spaces:['library']});
   assert.equal(actor.isOwner,false);
   assert.deepEqual(actor.spaces,['library']);
   const nested=await withTestInstance(env=>{
    assert.notEqual(env.HERALD_KEY,process.env.HERALD_KEY);
    assert.ok(existsSync(env.HERALD_KEY));
    return env.HERALD_KEY;
   });
   assert.ok(!existsSync(nested));
  });
 `);
 assert.match(run('check',source),/SDK check: OK/);
 run('test',source);
 const manifestFile=join(source,'extension.json');
 const manifest=JSON.parse(readFileSync(manifestFile,'utf8'));
 for(const path of ['library','skills/guide','companion','assets'])mkdirSync(join(source,path),{recursive:true});
 const resources=['library/overview.md','skills/guide/SKILL.md','companion/tool.py'];
 for(const path of [...resources,'library/private.md','library/.draft.md','library/test-notes.md','assets/.env','companion/other.py']){
  writeFileSync(join(source,path),path);
 }
 symlinkSync(join(source,'companion'),join(source,'assets/link'),'dir');
 symlinkSync(join(source,'library/overview.md'),join(source,'assets/link.md'));
 for(const path of ['../reader/library/overview.md','companion/../library/overview.md','assets/.env','assets/link.md',
  'assets/link/tool.py','library/private.md','library/test-notes.md','assets/.git/config','assets/unknown.py']){
  writeFileSync(manifestFile,JSON.stringify({...manifest,assets:[path]}));
  assert.throws(()=>run('build',source),err=>err.status!==0);
 }
 writeFileSync(manifestFile,JSON.stringify({...manifest,assets:['companion/tool.py']}));
 run('build',source);
 const built=join(source,'dist','reader');
 for(const path of resources)assert.equal(readFileSync(join(built,path),'utf8'),path);
 for(const path of ['assets','library/private.md','library/.draft.md','library/test-notes.md','companion/other.py','tests']) {
  assert.equal(existsSync(join(built,path)),false);
 }
 assert.match(readFileSync(join(built,'web/index.mjs'),'utf8'),/@herald\/sdk\/web/);
 const {readExtension}=await import('../core/extension-loader.ts');
 assert.throws(()=>run('test',built),err=>err.status!==0);
 const compiled=await readExtension(built);
 assert.equal(compiled.name,'reader');
 // One compiler invocation must still keep ambient globals per project.
 const second=join(dir,'packages','second');
 run('init',second);
 writeFileSync(join(source,'helper.d.ts'),'declare const accidental: string;');
 writeFileSync(join(second,'accidental.ts'),'export const leak = accidental;');
 assert.throws(()=>run('check',join(dir,'packages')),err=>String(err.stdout).includes('accidental'));
 rmSync(join(second,'accidental.ts'));
 assert.match(run('check',join(dir,'packages')),/SDK check: OK \(2\)/);
 writeFileSync(join(second,'extension.json'),JSON.stringify({name:'second',description:'x',version:'1.0.0',requiresSdk:['future.feature']}));
 for(const [locale,message] of [['en','Missing SDK features'],['zh-CN','当前宿主缺少 SDK 接口']]){
  assert.throws(()=>execFileSync(process.execPath,[cli,'check',second],{
   cwd:dir,env:{...process.env,HERALD_LANG:locale},stdio:'pipe',
  }),err=>String(err.stderr).includes(message));
 }
});
