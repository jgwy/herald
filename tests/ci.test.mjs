import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,globSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const cli = ['scripts/check.mjs','scripts/herald-neutral/scripts/check.mjs']
 .map(file=>resolve(import.meta.dirname,'..',file)).find(existsSync);
const {docsOnly,suites,group,scope}=await import(pathToFileURL(cli).href);

test('only a complete list of documentation paths takes the fast path',()=>{
 assert.ok(docsOnly(['docs/en/modules.md','docs/zh/modules.md','docs/CHANGELOG.md','docs/SECURITY.md','README.md']));
 for (const paths of [[],['core/old.ts','docs/new.md'],['skills/a/SKILL.md'],['prompts/README.md'],
  ['.github/workflows/ci.yml'],['deploy/worker/package-lock.json'],['.nvmrc']]) assert.equal(docsOnly(paths),false);
});

test('each test is assigned once, including new nested suites',()=>{
 const assignments=suites();
 assert.deepEqual(Object.keys(assignments).sort(),['permissions','runtime','sdk']);
 const files=Object.values(assignments).flat();
 assert.equal(new Set(files).size,files.length);
 for (const file of globSync(['tests/*.test.mjs','{examples,extensions,harnesses,channels}/*/tests/*.test.mjs']))
  assert.ok(files.includes(file),file);
 assert.equal(group('tests/team-access.test.mjs'),'permissions');
 assert.equal(group('tests/http-client.test.mjs'),'sdk');
 assert.equal(group('extensions/sample/tests/new.test.mjs'),'runtime');
});

test('a failing group reports its location and does not suppress siblings',t=>{
 const dir=mkdtempSync(join(tmpdir(),'ci-reporter-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'tests'));
 writeFileSync(join(dir,'tests/authority.test.mjs'),"import test from 'node:test';test('denied',()=>{throw Error('fixture')});");
 writeFileSync(join(dir,'tests/check.test.mjs'),"import test from 'node:test';test('other',()=>{});");
 const summary=join(dir,'summary.md');
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{
  cwd:dir,encoding:'utf8',env:{PATH:process.env.PATH,GITHUB_STEP_SUMMARY:summary,GITHUB_ACTIONS:'true'},
 });
 const result=run('permissions','runtime');
 assert.equal(result.status,1);
 const report=readFileSync(summary,'utf8');
 assert.match(report,/❌ permissions/);
 assert.match(report,/✅ runtime/);
 assert.match(result.stderr,/::error file=tests\/authority.test.mjs,line=1/);
 assert.equal(run('unknown').status,2);
 assert.equal(run('sdk').status,1);
});

test('CI keeps platform coverage and selects expensive checks from changed inputs',()=>{
 assert.equal(scope(['core/tasks/dispatch.ts']).worker,false);
 assert.equal(scope(['core/tasks/start-pool.ts']).worker,true);
 assert.equal(scope(['tests/worker-capacity.integration.mjs']).worker,true);
 assert.equal(scope(['core/tasks/dispatch.ts']).docs_only,false);
 assert.equal(scope(['deploy/worker/Dockerfile','docs/guide.md']).worker,true);
 assert.equal(scope(['scripts/check.mjs']).docs,true);
 assert.equal(scope(['pnpm-lock.yaml']).dependencies,true);
 assert.equal(scope(['docs/zh/operations.md']).docs_only,true);
 assert.equal(scope(['examples/example-fleet/README.md']).docs,true);
 assert.deepEqual(scope(undefined),{docs_only:false,docs:true,worker:true,dependencies:true});
});

test('docs work in a fresh checkout and report broken files, translations and anchors',t=>{
 const dir=mkdtempSync(join(tmpdir(),'ci-docs-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 for(const sub of ['docs/en','docs/zh','scripts'])mkdirSync(join(dir,sub),{recursive:true});
 copyFileSync(join(dirname(cli),'check-docs.mjs'),join(dir,'scripts/check-docs.mjs'));
 const run=()=>spawnSync(process.execPath,[cli,'docs'],{cwd:dir,encoding:'utf8',env:{PATH:process.env.PATH}});
 const write=(file,text)=>writeFileSync(join(dir,file),text);
 write('README.md','# Welcome\n[Setup](docs/en/README.md#run-cli-1) [中文](docs/zh/README.md#%E5%AE%89%E8%A3%85)\n');
 write('docs/en/README.md','# Setup\n## Run `CLI`\n## Run CLI\n~~~sh\n[example](absent)\n~~~\n');
 write('docs/zh/README.md','# 指南\n## 安装\n![图](../logo.svg)\n`[示例](absent)`\n');
 write('docs/logo.svg','<svg/>');
 const ok=run();
 assert.equal(ok.status,0,ok.stderr);
 assert.match(ok.stdout,/3 Markdown files, 3 local links and assets checked/);
 write('docs/en/guide.md','# Guide');
 write('README.md','[bad](docs/en/README.md#absent)\n<img src="unknown.png">\n[manual]: docs/missing.md\n');
 const bad=run();
 assert.equal(bad.status,1);
 for(const message of ['missing translation docs/zh/guide.md','missing heading docs/en/README.md#absent',
  'missing or out-of-tree file unknown.png','missing or out-of-tree file docs/missing.md'])
  assert.ok(bad.stderr.includes(message),bad.stderr);
});
