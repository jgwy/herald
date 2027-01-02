// Verify the published interfaces in an empty project with no registry access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const output = resolve(process.argv[2] || 'sdk-packages');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const host = read('package.json');
const version = host.version;
const archives = ['sdk','dev','client'].map(id => `herald-${id}-${version}.tgz`);
const work = mkdtempSync(join(tmpdir(),'herald-consumer-'));
// Match complete absolute directory names, even in escaped JSON strings.
// A short checkout path such as /app can also be a prefix of ./approvals.js.
const roots=[process.cwd(),work].map(p=>RegExp.escape(p.replaceAll('\\','/')));
const localPath=new RegExp('(?:^|[^A-Za-z0-9_./-])(?:'+roots.join('|')+')(?=$|[^A-Za-z0-9_.-])');
const files = join(work,'archives');
const project = join(work,'app');
const modules = join(project,'node_modules');
const options = {
 cwd:project, stdio:'inherit',
 env:{PATH:process.env.PATH, HOME:work, TMPDIR:work, npm_config_offline:'true', npm_config_cache:join(work,'cache')},
};
const run = (command, ...args) => execFileSync(command,args,options);

try {
 mkdirSync(project);
 for (const cmd of ['sdk','client']) {
  execFileSync(process.execPath,[`scripts/${cmd}.mjs`,'pack',files],{stdio:'inherit'});
 }
 assert.deepEqual(readdirSync(files).sort(),[...archives].sort());

 // Resolve third-party dependencies from the frozen installation only. The three
 // packages under test must come through npm's tarball installer and bin linking.
 const dependencies = {}, overrides = {};
 for (const file of archives) {
  const archive = join(files,file);
  const pkg = JSON.parse(execFileSync('tar',['-xOzf',archive,'package/package.json'],{encoding:'utf8'}));
  assert.equal(file, pkg.name.replace('@herald/','herald-')+'-'+version+'.tgz');
  assert.equal(pkg.version,version);
  assert.equal(pkg.license,host.license);
  assert.equal(pkg.scripts,undefined);
  dependencies[pkg.name]='file:'+archive;
  for (const [id,required] of Object.entries(pkg.dependencies ?? {})) {
   assert.equal(required,host.dependencies[id] ?? host.devDependencies[id],id+' must be pinned by the host');
   const path=realpathSync(join('node_modules',id));
   assert.equal(read(join(path,'package.json')).version,required,id+' installed version mismatch');
   dependencies[id]=overrides[id]='file:'+path;
  }
 }
 writeFileSync(join(project,'package.json'),JSON.stringify({name:'consumer',private:true,type:'module',dependencies,overrides}));
 run('npm','install','--offline','--ignore-scripts','--no-package-lock','--no-audit','--no-fund');

 for (const name of ['sdk','dev','client']) {
  const dir = join(modules,'@herald',name);
  const pkg = read(join(dir,'package.json'));
  assert.equal(pkg.name,'@herald/'+name);
  assert.deepEqual(readFileSync(join(dir,'LICENSE')), readFileSync('LICENSE'), name+' license mismatch');
  for (const entry of readdirSync(dir,{recursive:true,withFileTypes:true})) {
   if (entry.isDirectory()) continue;
   const path=join(entry.parentPath,entry.name);
   assert.ok(entry.isFile(), 'Unexpected link in '+name);
   if (name==='sdk') assert.ok(path===join(dir,'LICENSE')||path===join(dir,'package.json')||/\.d\.m?ts$/.test(entry.name),'Unexpected SDK implementation: '+entry.name);
   if (entry.name===archives[0] && name==='dev') {
    assert.ok(readFileSync(path).equals(readFileSync(join(files,archives[0]))),'Toolkit contains a different SDK');
    continue;
   }
   const source=readFileSync(path,'utf8');
   assert.ok(!localPath.test(source.replace(/\\+/g,'/')) &&
    !/(?:file:\/\/\/|\/(?:Users|home)\/[^/\s]+\/|[a-z]:[\\/]Users[\\/])/i.test(source),'Local path in '+name+path.slice(dir.length));
  }
 }

 const bin=name=>join(modules,'.bin',name);
 run(bin('herald-dev'),'init','portal');
 // Preserve the public v0.2.2 scaffold, including its original manifest and SDK imports.
 // Never regenerate this consumer with the candidate toolkit.
 cpSync('tests/fixtures/sdk-0.2.2/team-portal',join(project,'team-portal'),{recursive:true});
 writeFileSync(join(project,'contract.mts'),`
  import {defineExtension, type WorkerPlacementProvider, supportsSdk} from '@herald/sdk';
  import {createWorkerPool, type WorkerMount} from '@herald/sdk/tasks';
  const pool=createWorkerPool({file:'/var/lib/worker/limits.sqlite',slots:1});
  const provider:WorkerPlacementProvider={
   close:pool.close,
   ready:(space,harness)=>space==='team'&&harness==='sample',
   hasNode:id=>id==='node1',
   connection:async id=>({context:id}),
   acquire:async()=>{
    const lease=pool.acquire();
    if(!lease)return;
    return {nodeId:'node1',image:'sha256:'+'a'.repeat(64),lease,
     mapSource:(mount:WorkerMount)=>mount.readOnly?'/data/readonly':undefined};
   }
  };
  if(supportsSdk('worker.placement'))defineExtension({workerPlacement:provider});
  import {defineWebExtension} from '@herald/sdk/web';
  import {profileEnv} from '@herald/sdk/driver';
  import {taskEvents} from '@herald/sdk/tasks';
  import {closeCards} from '@herald/sdk/messaging';
  import {fixtureActor} from '@herald/dev/testing';
  import {createClient} from '@herald/client';
  const snapshot = taskEvents.activity(fixtureActor(), {spaceId:'shared'});
  const same:Promise<typeof snapshot> = createClient('https://example.invalid').activity('shared');
 `);
 run(bin('tsc'),'--strict','--noEmit','--allowImportingTsExtensions','--target','ES2022','--module','NodeNext',
  '--jsx','react-jsx','contract.mts','portal/index.ts','portal/web/index.tsx','team-portal/index.ts','team-portal/web/index.tsx');
 writeFileSync(join(project,'portal/tests/consumer.test.mjs'),`
  import {test} from 'node:test';
  import assert from 'node:assert/strict';
  import {fixtureActor} from '@herald/dev/testing';
  import {createClient} from '@herald/client';
  test('client and fixture exports work from an installed extension',async()=>{
   const [spaceId] = fixtureActor().spaces;
   const snapshot = {spaceId,running:1,queued:0,cursor:'test'};
   const client = createClient('https://example.invalid',{fetch:async url=>{
    assert.equal(url.pathname,'/api/v1/activity');
    assert.equal(url.searchParams.get('spaceId'),spaceId);
    return Response.json(snapshot);
   }});
   assert.deepEqual(await client.activity(spaceId),snapshot);
  });
 `);
 run(bin('herald-dev'),'test','portal');
 run(bin('herald-dev'),'build','portal');
 for (const entry of ['index.mjs','web/index.mjs']) {
  const built=join(project,'portal/dist/portal',entry);
  run(process.execPath,'--check',built);
  assert.ok(!readFileSync(built,'utf8').includes('herald-consumer-'),'Build path in '+entry);
 }
 run(bin('herald-dev'),'build','team-portal');
 // Deploy the artifact alone. Resolution must not reach the development project's dependencies.
 const previous=join(work,'deployed/team-portal');
 cpSync(join(project,'team-portal/dist/team-portal'),previous,{recursive:true});
 assert.deepEqual(read(join(previous,'extension.json')),read('tests/fixtures/sdk-0.2.2/team-portal/extension.json'));
 for(const args of [['scripts/sdk.mjs','check',previous],['tests/sdk-upgrade.mjs',previous]]){
  execFileSync(process.execPath,args,{env:options.env,stdio:'inherit'});
 }
 mkdirSync(output,{recursive:true});
 for (const file of archives) copyFileSync(join(files,file),join(output,file));
 console.log(`Verified ${archives.length} archives for ${version} in an offline consumer`);
} finally { rmSync(work,{recursive:true,force:true}); }
