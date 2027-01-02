// The same named checks run locally and in pull requests.
import {spawnSync} from 'node:child_process';
import {appendFileSync, existsSync, globSync, readFileSync, realpathSync} from 'node:fs';
import {basename, join, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {gzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';

const here = import.meta.dirname;
const node = process.execPath;
const baseline = ['types','boundaries','syntax','egress','permissions','runtime','sdk'];
const paths = patterns => globSync(patterns,{exclude:['**/node_modules/**','**/dist/**','**/.git/**']}).sort();

export function group(file) {
 const name=basename(file);
 if (file.startsWith('examples/') || /(?:sdk|plugin|extension|http-client|component-boundaries)/.test(name)) return 'sdk';
 if (/^(approval|auth|fences|grant|mcp|member|route-auth|scoped-|security|team-|global-group|task-authorization|gitremote|cli-revocation)/.test(name)) return 'permissions';
 return 'runtime';
}

export function suites() {
 const files=paths('{tests,channels,harnesses,examples,extensions}/**/*.test.{mjs,js,ts,cjs,mts}');
 if (process.env.HERALD_CHECK_ROOT && existsSync('private/tests')) files.push(...paths('private/tests/**/*.test.mjs'));
 return Object.groupBy(files,group);
}

export function docsOnly(files) {
 return files.length>0 && files.every(path=>/^(?:docs\/|README\.md$|LICENSE$|CITATION\.cff$)/.test(path));
}

export function scope(files) {
 const changed=re=>!files?.length || files.some(path=>re.test(path));
 return {
  docs_only:docsOnly(files||[]),
  docs:changed(/^(?:docs\/|.*\.md$|LICENSE$|CITATION\.cff$|\.github\/workflows\/|scripts\/check)/),
  worker:changed(/^(?:deploy\/worker\/|deploy\/check-worker\.sh$|deploy\/skills-manifest\.example\.json$|core\/tasks\/start-pool\.ts$|tests\/worker-capacity\.integration\.mjs$|core\/profile\.mjs$|prompts\/.*\.mjs$|\.nvmrc$|\.dockerignore$)/),
  dependencies:changed(/(?:^|\/)(?:package(?:-lock)?\.json|pnpm-(?:lock|workspace)\.yaml)$/),
 };
}

function plan() {
 // Only trust the diff when the expected base is present in the checkout.
 const base=process.env.CHANGE_BASE;
 let paths;
 if (['pull_request','push','merge_group'].includes(process.env.GITHUB_EVENT_NAME) && /^[a-f0-9]{40}$/.test(base||'')) {
  const parent=spawnSync('git',['rev-parse','HEAD^1'],{encoding:'utf8'});
  if (parent.status===0 && parent.stdout.trim()===base) {
   const diff=spawnSync('git',['diff','--no-renames','--name-only','-z',base,'HEAD'],{encoding:'utf8'});
   if (diff.status===0) paths=diff.stdout.split('\0').filter(Boolean);
  }
 }
 const result=scope(paths);
 if (process.env.GITHUB_EVENT_NAME==='workflow_dispatch') result.worker=process.env.BUILD_WORKER==='true';
 console.log(result);
 if (process.env.GITHUB_OUTPUT) for(const [key,value] of Object.entries(result)) {
  appendFileSync(process.env.GITHUB_OUTPUT,key+'='+value+'\n');
 }
}

function command(bin,...args) {
 const result=spawnSync(bin,args,{stdio:['ignore','pipe','pipe'],encoding:'utf8',maxBuffer:64*1024*1024});
 const out=[result.stdout,result.stderr].filter(Boolean).join('\n').trim();
 if (result.error || result.status!==0) {
  const detail=[out,result.error?.message].filter(Boolean).join('\n') || 'Exit '+(result.signal || result.status);
  throw Error(detail);
 }
 return out;
}

function syntax() {
 const errors=[];
 let count=0;
 const {parseSync}=createRequire(resolve('package.json'))('vite');
 for (const f of paths(['{core,channels,harnesses,prompts,deploy,extensions,examples,tests,scripts}/**/*.mjs','deploy/**/*.sh'])) {
  count++;
  try {
   if (f.endsWith('.sh')) command('bash','-n',f);
   else {
    const parsed=parseSync(f,readFileSync(f,'utf8'));
    if (parsed.errors.length) errors.push(...parsed.errors.map(e=>e.codeframe||f+': '+e.message));
   }
  } catch (error) { errors.push(f+'\n'+error.message); }
 }
 if (errors.length) throw Error(errors.join('\n'));
 return count+' JavaScript and shell files';
}

function tests(files) {
 if (!files?.length) throw Error('No tests discovered');
 const out=command(node,'--test','--test-reporter=spec','--test-timeout=90000',...files);
 const summary=out.split('\n').filter(l=>/^ℹ (tests|pass|fail|cancelled|skipped|todo|duration_ms) /.test(l));
 if (!summary.some(l=>/^ℹ pass [1-9]/.test(l))) throw Error('No passing tests\n'+out);
 console.log(summary.join('\n'));
 for (const line of out.split('\n')) if (line.includes('# SKIP') || line.startsWith('﹣ ')) console.log(line);
 if (process.env.CI) {
  const slowest=out.split('\n').filter(l=>/^✔ .+\([\d.]+ms\)$/.test(l))
   .map(line=>({line,ms:Number(line.match(/\(([\d.]+)ms\)$/)[1])})).sort((a,b)=>b.ms-a.ms).slice(0,3);
  for (const {line} of slowest) console.log(line.slice(0,180));
 }
 return files.length+(files.length===1?' file':' files')+' · '+summary.filter(l=>/^ℹ (pass|skipped|todo) /.test(l)).map(l=>l.slice(2)).join(' · ');
}

function build() {
 console.log(command(node,'scripts/build.mjs'));
 const files=globSync('dist/assets/*.js');
 if (!files.length || !existsSync('dist/index.html')) throw Error('Missing production dashboard assets');
 const bytes=files.reduce((sum,path)=>sum+gzipSync(readFileSync(path)).length,0);
 return files.length+' JS bundles · '+(bytes/1024).toFixed(1)+' KiB gzip total';
}

// Only include the known aggregate in summaries, keeping command details in the log.
function summarize(output,pattern) {
 console.log(output);
 return output.match(pattern)?.[0].trim() ?? 'Passed';
}

function main(args) {
 if (args[0]==='plan') return plan();
 const sets=suites();
 const checks={
  types:()=>{
   const failures=[];
   for (const file of ['tsconfig.json','web/tsconfig.json']) {
    try { command('node_modules/.bin/tsc','-p',file,'--noEmit'); }
    catch (error) { failures.push(file+'\n'+error.message); }
   }
   if (failures.length) throw Error(failures.join('\n'));
   return 'Backend and dashboard';
  },
  boundaries:()=>summarize(command(node,join(here,'check-boundaries.mjs')),/\d+ files, \d+ violations/),
  syntax,
  egress:()=>summarize(command('python3','-B','-m','unittest','deploy/egress/test_policy.py'),/\d+ tests/),
  linux:()=>{
   if (process.platform!=='linux' || !existsSync('/proc/self/fd')) throw Error('Linux with /proc is required');
   return tests(['fences','backup','backup-consistency','instances','modules','upgrade-and-permissions',
    'prod-painpoints-memory-and-ci','start-pool','worker-capacity','placement-provider','idle-scheduling','gitremote-https','scoped-connections','task-events','http-client',
    'dashboard-complete-notice','team-rbac-chat','approval-lifecycle','dashboard-visibility','idle-work','task-event-streams','ci'].map(name=>'tests/'+name+'.test.mjs'));
  },
  permissions:()=>tests(sets.permissions),
  runtime:()=>tests(sets.runtime),
  sdk:()=>tests(sets.sdk),
  packages:()=>summarize(command(node,join(here,'verify-packages.mjs'),'sdk-packages'),/Verified \d+ archives for [0-9.]+/),
  build,
  browser:()=>tests(['tests/web-shell.browser.mjs']),
  docs:()=>summarize(command(node,'scripts/check-docs.mjs'),/\d+ (?:Markdown|HTML) files, \d+ (?:local|internal) links and assets checked/),
  bench:()=>{
   const queue=JSON.parse(command(node,'tests/dispatch.bench.mjs'));
   const pool=JSON.parse(command(node,'tests/start-pool.bench.mjs','11','4','38'));
   console.log({queue,pool});
   return 'Queue median '+queue.medianMs.toFixed(3)+' ms · launch p95 '+pool.p95WaitMs+' ms · peak '+pool.peak;
  },
 };
 if (args.includes('--list') || args.includes('--help')) {
  console.log('scripts/check [--list | --full | CHECK ...]\nDefault: '+baseline.join(' ')+'\nAvailable: '+Object.keys(checks).join(' '));
  for (const [name,files] of Object.entries(sets)) console.log(name+' ('+files.length+')\n  '+files.join('\n  '));
  return;
 }
 const selected=args.length===0 ? baseline : args.length===1 && args[0]==='--full'
  ? [...baseline,'packages','build','browser','docs'] : [...new Set(args)];
 if (selected.some(name=>!Object.hasOwn(checks,name))) {
  console.error('Unknown check. Run scripts/check --list');process.exitCode=2;return;
 }
 const rows=[];
 const failures=[];
 for (const name of selected) {
  const started=performance.now();
  let info='',ok=false;
  console.log('=== '+name+' ===');
  try {
   info=checks[name]()||'';
   ok=true;
  } catch (error) {
   process.exitCode=1;
   console.error(error.message);
   const locations=new Set();
   for (const line of error.message.split('\n')) {
    const m=line.match(/^(?:test at )?([a-zA-Z0-9_./-]+\.(?:[cm]?[tj]sx?))[:(](\d+)[:,](\d+)/);
    if (!m || locations.has(m[1]) || locations.size>=10) continue;
    locations.add(m[1]);
    const target=m[1]+':'+m[2];
    failures.push('- '+name+' · `'+target+'`');
    if (process.env.GITHUB_ACTIONS) console.error('::error file='+m[1]+',line='+m[2]+',col='+m[3]+'::'+name+' failed at '+target);
   }
   const first=[...locations].find(path=>/\.(?:test|browser)\./.test(path));
   const reproduce=first?'node --test '+first:'scripts/check '+name;
   info='Failed · `'+reproduce+'`';
   console.error('Reproduce: '+reproduce);
   if (process.env.GITHUB_ACTIONS) console.error('::error title='+name+' failed::Run scripts/check '+name);
  }
  const seconds=((performance.now()-started)/1000).toFixed(2);
  console.log(name+' '+(ok?'passed':'failed')+' ('+seconds+' s)');
  rows.push('| '+(ok?'✅':'❌')+' '+name+' | '+seconds+' s | '+info+' | `scripts/check '+name+'` |');
 }
 if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,[
   '### Verification · Node '+process.version,'','| Check | Duration | Details | Reproduce |','|---|---:|---|---|',...rows,'',...failures,'','',
  ].join('\n'));
 }
 if (!process.exitCode) console.log('check: OK');
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href===import.meta.url) main(process.argv.slice(2));
