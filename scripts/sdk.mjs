#!/usr/bin/env node
// The host and the standalone CLI share manifest validation, type checks and builds.
// Only the running host supplies SDK implementations.
import {execFileSync} from 'node:child_process';
import {copyFileSync,cpSync,existsSync,globSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {compileFunction} from 'node:vm';

import {withTestInstance} from './sdk-fixture.mjs';

const zh=/^zh/i.test(process.env.HERALD_LANG || process.env.LC_ALL || process.env.LANG || '');
const tr=(en,cn)=>zh?cn:en;
// Type entry points shared by local checks and both distribution archives.
const entriesByPath={'.':'core/sdk','./driver':'core/sdk-base','./web':'web/sdk',
 './tasks':'core/sdk/tasks','./messaging':'core/sdk/messaging'};
const read = file => readFileSync(file, 'utf8');
const json = value => JSON.stringify(value, null, 2) + '\n';
function write(file, value) {
 mkdirSync(dirname(file), {recursive:true});
 writeFileSync(file, value, {flag:'wx'});
}

async function scaffold(root, dir, pkg) {
 const {FORMAT_VERSIONS}=await load(root,'version',pkg.name==='@herald/dev');
 const {version} = pkg;
 const dev=pkg.devDependencies || pkg.dependencies;
 const name = basename(dir);
 if (!/^[a-z][a-z0-9-]{1,48}$/.test(name)) throw Error(tr('Use a lowercase kebab-case folder name such as team-portal','请用小写字母与连字符命名，例如 team-portal'));
 if (existsSync(dir)) throw Error(tr('Choose a new folder: ','请选择新目录：')+dir);
 const range = '~' + version;
 mkdirSync(dir,{recursive:true});
 if (pkg.name==='@herald/dev') {
  mkdirSync(join(dir,'vendor'));
  const archive='herald-sdk-'+version+'.tgz';
  copyFileSync(join(root,archive),join(dir,'vendor',archive));
 } else pack(root,join(dir,'vendor'),pkg,false);
 write(join(dir,'extension.json'), json({name, schemaVersion:FORMAT_VERSIONS.componentManifest, version:'1.0.0', description:'Team portal', herald:range, requiresSdk:['team.tasks','chat.shared','i18n']}));
 write(join(dir,'package.json'), json({name, private:true, type:'module', engines:pkg.engines, packageManager:pkg.packageManager, devDependencies:{
  '@herald/sdk':'file:./vendor/herald-sdk-'+version+'.tgz',
  '@types/node':dev['@types/node'], '@types/react':dev['@types/react'], typescript:dev.typescript,
 }}));
 write(join(dir,'tsconfig.json'), json({compilerOptions:{
  strict:true, target:'ES2022', module:'ESNext', moduleResolution:'Bundler', jsx:'react-jsx',
  noEmit:true, skipLibCheck:true, allowImportingTsExtensions:true,
 }, include:['index.ts','web/**/*.tsx']}));
 write(join(dir,'summary.ts'), `export function countSpaces(spaces:readonly string[]) {
 return {spaces:spaces.length};
}
`);
 write(join(dir,'tests/summary.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import {countSpaces} from '../summary.ts';

test('count only supplied spaces',()=>{
 assert.deepEqual(countSpaces(['shared']),{spaces:1});
 assert.deepEqual(countSpaces([]),{spaces:0});
});
`);
 write(join(dir,'index.ts'), `import {defineExtension, defineService, readableSpaces, requireRole, teamTasks, webChat, type Actor} from '@herald/sdk';
import {countSpaces} from './summary.ts';

function summary(actor: Actor) {
 return countSpaces(readableSpaces(actor));
}

export default defineExtension({
 name: '${name}',
 services: {summary: defineService('1.0.0', {summary})},
 stateForActor: summary,
 routes(app) {
  app.get('/api/${name}/summary', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
   return summary(actor);
  });
  // Resolve the actor from this request. Never cache a member's view across requests.
  app.get('/api/${name}/workspace', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {threads, sharedSpaces} = webChat.listThreads(actor);
   return {
    sharedSpaces,
    conversations: threads.filter(t => t.shared).map(t => ({id:t.id, title:t.title, spaceId:t.spaceId})),
    active: teamTasks.list(actor, {filter:'active'}).tasks,
   };
  });
 },
});
`);
 write(join(dir,'web/index.tsx'), `import {Card, defineWebExtension, orgLabel, useExtensionState, useExtensionText, extensionText} from '@herald/sdk/web';

function Portal() {
 const data = useExtensionState<{spaces: number}>('${name}');
 const tr = useExtensionText('${name}');
 return <Card title={orgLabel()}>{tr('spaces', {count:data?.spaces ?? 0})}</Card>;
}

export default defineWebExtension({
 locales: {
  en: {title:'Team portal', spaces:'Visible spaces: {count}'},
  'zh-CN': {title:'团队门户', spaces:'可访问的工作空间：{count}'},
 },
 pages: [{id: '${name}', get label(){return extensionText('${name}','title');}, component: Portal}],
});
`);
 console.log(tr('Created','已创建'), dir);
 const shell = "'" + dir.replaceAll("'", "'\\''") + "'";
 const cmd=pkg.name==='@herald/dev'?'herald-dev':'node scripts/sdk.mjs';
 for(const action of ['check','test','build']) console.log('  '+cmd+' '+action+' '+shell);
 console.log(tr('Install editor types with pnpm install in the new project.','在新项目中运行 pnpm install 安装编辑器类型。'));
}

function resolveFrom(root,id) {
 return createRequire(join(root,'package.json')).resolve(id);
}

function emit(root, args) {
 const tsc=join(dirname(resolveFrom(root,'typescript/package.json')),'bin/tsc');
 // TypeScript can resolve project files through a symlinked shell PWD while
 // --rootDir comes from the real module path. Give both the same project root.
 execFileSync(process.execPath,[tsc,...args],{cwd:root,env:{...process.env,PWD:resolve(root)},stdio:'inherit'});
}

const load=(root,name,installed)=>import(pathToFileURL(join(root,'core',name+(installed?'.js':'.ts'))).href);

// Ship only declared runtime resources and the two conventional document
// layouts. Never recursively copy a checkout or follow a link in a resource path.
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const cliAssets=new Set(['cli.mjs','cli.owner.mjs']);
const reserved=/(^|[._-])(tests?|spec|__tests__|fixtures?|secrets?|credentials?|private|tokens?|passwd|passwords?|keys?|env|node_modules|dist)([._-]|$)/i;
function assetFiles(dir,extra=[]) {
 const invalid=tr('Invalid or unsafe extension asset','扩展资源无效或不安全');
 if(!Array.isArray(extra))throw Error(invalid);
 const paths=new Set(extra);
 for(const folder of ['library','skills']) {
  const base=join(dir,folder);
  if(!stat(base))continue;
  if(!stat(base).isDirectory())throw Error(invalid+' '+folder);
  for(const name of readdirSync(base)) {
   if(name.startsWith('.') || reserved.test(name))continue;
   if(folder==='library') {
    if(name.endsWith('.md'))paths.add('library/'+name);
   } else {
    const skill=join(base,name);
    if(stat(skill)?.isSymbolicLink())throw Error(invalid+' skills/'+name);
    if(stat(skill)?.isDirectory() && stat(join(skill,'SKILL.md')))paths.add('skills/'+name+'/SKILL.md');
   }
  }
 }
 for(const path of paths) {
  if(typeof path!=='string' || !(/^(assets|companion|skills|library|locales)\//.test(path) || path==='skills-manifest.json' || cliAssets.has(path)) ||
     !/\.(md|py|js|mjs|css|html|json|txt|svg|png|webp|jpg|jpeg|woff2)$/.test(path))throw Error(invalid);
  let source=dir;
  const parts=path.split('/');
  for(const [i,part] of parts.entries()) {
   if(!/^[\p{L}\p{N}_-][\p{L}\p{N} ._-]*$/u.test(part) || reserved.test(part))throw Error(invalid+' '+path);
   source=join(source,part);
   const info=stat(source);
   if(i===parts.length-1 ? !info?.isFile() || info.nlink!==1 : !info?.isDirectory())throw Error(invalid+' '+path);
  }
  // The CLI registers a strict function body. Check syntax without running it.
  if(cliAssets.has(path)) {
   try { compileFunction('"use strict";\n'+read(source)); }
   catch(error) { throw Error(path+': '+error.message); }
  }
 }
 return paths;
}

async function inspect(root,dir,kind,installed) {
 const {heraldRange,satisfies}=await load(root,'version',installed);
 const {serverEntry,webEntry,validChannelId}=await load(root,'extension-paths',installed);
 const file = kind + '.json';
 const manifest=JSON.parse(read(join(dir,file)));
 if (manifest.name!==basename(dir) || !manifest.description || !manifest.version || satisfies(manifest.version,'*')!==true) {
  throw Error(tr('Check '+file+' name, description and version','请检查 '+file+' 的名称、描述和版本'));
 }
 if (kind === 'channel' && !validChannelId(manifest.name)) throw Error(tr('Invalid or reserved channel name','渠道名称无效或已保留'));
 const compatible = heraldRange(manifest,undefined,zh?'zh-CN':'en');
 if (!compatible.ok) throw Error(compatible.error);
 if (compatible.warn) console.warn(compatible.warn);
 const server = kind === 'extension' ? serverEntry(dir) : join(dir,kind+'.ts');
 if (server && !existsSync(server)) throw Error(tr('Missing entry: ','缺少入口：')+basename(server));
 if (!server) throw Error(tr('Missing server entry','缺少服务端入口')+' (index.ts, index.mjs, index.js)');
 // Node --check may parse a .ts entry as JavaScript outside a package scope.
 // Check TS entries with the compiler below, enforcing native type stripping.
 if (kind === 'harness') {
  for (const name of ['driver.mjs','run.mjs','login.mjs']) {
   const source = join(dir,name);
   if (existsSync(source)) execFileSync(process.execPath, ['--check',source], {stdio:'inherit'});
  }
 }
 if (!server.endsWith('.ts')) execFileSync(process.execPath, ['--check',server], {stdio:'inherit'});
 const web = webEntry(dir);
 const entries = [server,web].filter(file => file && /\.tsx?$/.test(file));
 if (web && /\.(jsx?|mjs)$/.test(web)) {
  const {transformWithOxc} = await import(pathToFileURL(resolveFrom(root,'vite')).href);
  await transformWithOxc(read(web), web, {lang:'jsx'});
 }
 if(kind==='extension')assetFiles(dir,manifest.assets);
 return {dir,entries,server,web,manifest};
}

async function check(root,dirs,kind,installed) {
 const tmp=mkdtempSync(join(tmpdir(),'herald-check-'));
 try {
  const types=id=>dirname(resolveFrom(root,'@types/'+id+'/package.json'));
  // Compile the host graph once. Each extension remains a distinct TS project.
  const snapshot=!installed && dirs.length>1;
  const base=snapshot?join(tmp,'types'):root;
  if(snapshot) {
   declarations(root,base,['--noCheck']);
   symlinkSync(join(root,'node_modules'),join(base,'node_modules'),'junction');
  }
  const sdk=path=>join(base,path+(installed||snapshot?'.d.ts':'.ts'));
  const paths={
   ...Object.fromEntries(Object.entries(entriesByPath).map(([key,path])=>['@herald/sdk'+key.slice(1),[sdk(path)]])),
   '#herald/sdk':[sdk('core/sdk')], '@herald/web-sdk':[sdk('web/sdk')],
   'react':[join(types('react'),'index.d.ts')], 'react/*':[join(types('react'),'*')],
  };
  const globals=(installed||snapshot)?[]:['core/ambient.d.ts','web/virtual-plugins.d.ts'].map(file=>join(root,file));
  const groups=[],configs=[],names=new Set();
  let failed=0;
  for(const dir of dirs) {
   try {
    const component=await inspect(root,dir,kind,installed);
    if(names.has(basename(dir))) throw Error(tr('Duplicate component','组件重名'));
    names.add(basename(dir));
    groups.push(component);
    const files=[...component.entries,...globals];
    // Every project keeps its own ambient declarations, even in a batch.
    const config=join(tmp,'project-'+groups.length+'.json');
    write(config,json({
     compilerOptions:{strict:true,skipLibCheck:true,noEmit:true,allowImportingTsExtensions:true,erasableSyntaxOnly:true,
      target:'ES2022',module:'ESNext',moduleResolution:'Bundler',jsx:'react-jsx',
      typeRoots:[...new Set(['node','react'].map(id=>dirname(types(id))))],types:['node','react'],paths},
     files:[...files,sdk('core/sdk')],include:[join(dir,'**/*.ts'),join(dir,'**/*.tsx')],
     exclude:[join(dir,'node_modules'),join(dir,'dist')],
    }));
    configs.push(config);
   } catch(error) { failed++;console.error(basename(dir)+': '+error.message); }
  }
  if(failed) throw Error(tr('Invalid component count','不合格组件数')+' '+failed);
  if(configs.length===1) emit(root,['-p',configs[0]]);
  else emit(root,['-b',...configs]);
  console.log('SDK check: OK ('+configs.length+')');
  return groups;
 } finally { rmSync(tmp,{recursive:true,force:true}); }
}

async function bundle(root,component) {
 const {dir,server,web,manifest}=component;
 const {build}=await import(pathToFileURL(resolveFrom(root,'vite')).href);
 const out=join(dir,'dist',manifest.name);
 if(stat(out)) throw Error(tr('Remove previous output before building','请先移走旧的构建目录')+' '+out);
 // Vite runs as a library without reading project config, .env or public assets.
 const chunks=[];
 for(const entry of [server,web].filter(Boolean)) {
  const result=await build({root:dir,configFile:false,envFile:false,publicDir:false,logLevel:'error',
   build:{write:false,minify:false,ssr:entry===server,lib:{entry,formats:['es'],fileName:()=> 'index.mjs'},
    rolldownOptions:{experimental:{attachDebugInfo:'none'},external:id=>!id.startsWith('.')&&!id.startsWith('/')&&!id.startsWith('\0')}},
  });
  const files=[result].flat().flatMap(chunk=>chunk.output);
  if(files.length!==1 || files[0].type!=='chunk') throw Error(tr('Expected one ESM module per entry','每个入口应构建为一个 ESM 模块'));
  chunks.push(files[0].code);
 }
 const assets=assetFiles(dir,manifest.assets);
 const dist=dirname(out);
 if(!stat(dist))mkdirSync(dist);
 if(!stat(dist).isDirectory())throw Error(tr('Expected an ordinary dist directory','dist 应为普通目录'));
 mkdirSync(out);
 try {
  write(join(out,'index.mjs'),chunks[0]);
  if(web)write(join(out,'web/index.mjs'),chunks[1]);
  write(join(out,'extension.json'),json(manifest));
  for(const file of assets)write(join(out,file),readFileSync(join(dir,file)));
 } catch(error) { rmSync(out,{recursive:true,force:true});throw error; }
 console.log(out);
}

function declarations(root,out,flags=[]) {
 for (const cfg of ['tsconfig.json','web/tsconfig.json']) {
  emit(root,['-p',cfg,'--noEmit','false','--emitDeclarationOnly','--noEmitOnError','--declaration','--rootDir',root,'--outDir',out,...flags]);
 }
}

function pack(root, dest, pkg, includeDev=true) {
 const tmp=mkdtempSync(join(tmpdir(),'herald-types-'));
 const out=join(tmp,'types'), kit=join(tmp,'package');
 try {
  declarations(root,out);
  // Include the declaration closure, never implementation files or the deployment profile.
  const seen = new Set();
  function collect(file) {
   if (seen.has(file)) return;
   seen.add(file);
   if (!/^(core|web|channels|prompts)\//.test(file)) throw Error('Unexpected SDK type dependency: '+file);
   const src = existsSync(join(out,file)) ? join(out,file) : join(root,file);
   const text = read(src).replace(/(from\s+|import\(|import\s+)(['"])(\.\.?\/[^'"]+)\2/g, (_,keyword,quote,spec) => {
    const imported = spec.replace(/\.(ts|tsx)$/, '').replace(/\.mjs$/, '');
    const ext = spec.endsWith('.mjs') ? '.mts' : '.ts';
    const dep = relative(out, resolve(out,dirname(file),imported+'.d'+ext));
    collect(dep);
    return keyword + quote + imported + (ext === '.mts' ? '.mjs' : '.js') + quote;
   });
   write(join(kit,file),text);
  }
  for(const path of Object.values(entriesByPath))collect(path+'.d.ts');
  const {dependencies:d,devDependencies:dev}=pkg;
  write(join(kit,'package.json'), json({
   name:'@herald/sdk',version:pkg.version,private:true,type:'module',license:pkg.license,engines:pkg.engines,
   exports:Object.fromEntries(Object.entries(entriesByPath).map(([key,path])=>[key,{types:'./'+path+'.d.ts'}])),
   dependencies:{fastify:d.fastify,zod:d.zod,'@types/node':dev['@types/node'],'@types/react':dev['@types/react']},
  }));
  mkdirSync(dest,{recursive:true});
  const archive=folder=>{
   copyFileSync(join(root,'LICENSE'), join(folder,'LICENSE'));
   execFileSync('npm',['pack','--cache',join(tmp,'cache'),'--offline','--ignore-scripts','--silent','--pack-destination',dest],{cwd:folder,stdio:'inherit'});
  };
  archive(kit);
  if(includeDev) {
   const tool=join(tmp,'dev');
   for(const name of ['core','web','channels','prompts']) {
    if(existsSync(join(kit,name)))cpSync(join(kit,name),join(tool,name),{recursive:true});
   }
   // Compile only the pure manifest and discovery helpers. Node cannot load
   // .ts from an installed dependency. Keep executable files on an allowlist.
   const helpers=join(tmp,'helpers');
   emit(root,['--ignoreConfig','--rewriteRelativeImportExtensions','--noCheck','--module','nodenext',
    '--target','es2023','--outDir',helpers,'--rootDir',root,'core/extension-paths.ts','core/version.ts']);
   for(const name of ['version','extension-paths','modules']) {
    copyFileSync(join(helpers,'core',name+'.js'),join(tool,'core',name+'.js'));
   }
   for(const file of ['sdk.mjs','sdk-fixture.mjs','sdk-fixture.d.mts']) {
    write(join(tool,'scripts',file),read(join(import.meta.dirname,file)));
   }
   const file='herald-sdk-'+pkg.version+'.tgz';
   copyFileSync(join(dest,file),join(tool,file));
   write(join(tool,'package.json'), json({
    name:'@herald/dev',version:pkg.version,private:true,type:'module',license:pkg.license,engines:pkg.engines,
    packageManager:pkg.packageManager,bin:{'herald-dev':'scripts/sdk.mjs'},
    exports:{'./testing':{types:'./scripts/sdk-fixture.d.mts',default:'./scripts/sdk-fixture.mjs'}},
    dependencies:{...JSON.parse(read(join(kit,'package.json'))).dependencies,typescript:dev.typescript,vite:dev.vite},
   }));
   archive(tool);
  }
 } finally { rmSync(tmp,{recursive:true,force:true}); }
}

export async function main(root) {
 const [command,arg] = process.argv.slice(2);
 const pkg = JSON.parse(read(join(root,'package.json')));
 const installed=pkg.name==='@herald/dev';
 try {
  if(command==='doctor') {
   const {SDK_FEATURES,FORMAT_VERSIONS}=await load(root,'version',installed);
   const versions=Object.fromEntries(['typescript','vite'].map(id=>[id,JSON.parse(read(resolveFrom(root,id+'/package.json'))).version]));
   console.log(json({node:process.version,sdk:pkg.version,formats:FORMAT_VERSIONS,mode:installed?'standalone':'host',...versions,features:SDK_FEATURES.length}));
   return;
  }
  if(command==='test'&&arg) {
   const dir=resolve(arg);
   const tests=globSync('tests/**/*.test.{js,cjs,mjs,ts,cts,mts}',{cwd:dir}).sort();
   if(!tests.length) throw Error(tr('No tests found under tests/','未在 tests/ 中找到测试'));
   await withTestInstance(env=>execFileSync(process.execPath,['--test',...tests],{cwd:dir,stdio:'inherit',env}),zh?'zh-CN':'en');
   return;
  }
  if (command === 'features') {
   const {SDK_FEATURES,FORMAT_VERSIONS} = await load(root,'version',installed);
   console.log(JSON.stringify({version:pkg.version, formats:FORMAT_VERSIONS, features:SDK_FEATURES},null,2));
   return;
  }
  if (command === 'pack' && !installed) return pack(root, resolve(arg || 'sdk-packages'),pkg);
  if (command === 'init' && arg) return await scaffold(root,resolve(arg),pkg);
  if (['check','check-channel','check-harness','build'].includes(command) && arg) {
   const kind = command.split('-')[1] || 'extension';
   const {externalDirs} = await load(root,'extension-paths',installed);
   const dirs = externalDirs(resolve(arg),kind+'.json');
   if (!dirs.length) throw Error(tr('Expected a component directory or a parent containing '+kind+'.json manifests','请指定含有 '+kind+'.json 的组件目录或其父目录'));
   const groups=await check(root,dirs,kind,installed);
   if(command==='build') for(const component of groups)await bundle(root,component);
   return;
  }
  throw Error(tr('Usage','用法')+' '+(installed?'herald-dev':'node scripts/sdk.mjs')+
   ' init <directory> | check <directory> | check-channel <directory> | check-harness <directory> | features | doctor | test <directory> | build <directory>'+(installed?'':' | pack [output-directory]'));
 } catch (e) {
  console.error(e.message);
  process.exitCode=1;
 }
}
if (import.meta.main) await main(fileURLToPath(new URL('../',import.meta.url)));
