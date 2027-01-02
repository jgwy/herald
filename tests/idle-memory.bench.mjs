// Run in a disposable, network-isolated Linux checkout with production dependencies.
// Each service gets an empty database and its own loopback ports. Report control PSS
// separately from containers and their shims. No task or upstream account is needed.
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

if(process.platform!=='linux')throw Error('Linux /proc is required');
const count=Number(process.argv.find(arg=>arg.startsWith('--instances='))?.slice(12)??3);
if (!Number.isSafeInteger(count)||count<1||count>300)throw Error('Expected --instances=1..300');
const headless=process.argv.includes('--headless');
const execArgv=process.argv.includes('--low-memory')?['--optimize-for-size','--max-semi-space-size=2']:[];
if(process.argv.includes('--load-sdk'))execArgv.push('--import','@larksuiteoapi/node-sdk');
const cache=process.argv.includes('--compile-cache');
if(cache) {
 if(!process.argv.includes('--low-memory'))throw Error('--compile-cache requires --low-memory');
 execArgv.unshift('--import','./deploy/compile-cache.mjs');
}
const root=mkdtempSync(join(tmpdir(),'control-idle-'));
function median(values){
 const sorted=values.toSorted((a,b)=>a-b);
 return (sorted[Math.floor((count-1)/2)]+sorted[Math.floor(count/2)])/2;
}
async function stop(child){
 if(child.exitCode!==null||child.signalCode!==null)return;
 const exited=once(child,'exit');
 child.kill('SIGTERM');
 await exited;
}
async function measure(phase){
 const processes=[];
 const readyMs=[];
 try {
  const plan=join(root,'modules.json');
  if(headless)writeFileSync(plan,JSON.stringify({dashboard:false,cli:false,channels:[],extensions:[],harnesses:['codex']}));
  for(let i=0;i<count;i++){
   const data=join(root,String(i)),key=data+'.key';
   if(phase==='initial')writeFileSync(key,randomBytes(32),{mode:0o600});
   const env={PATH:process.env.PATH,HOME:root,HERALD_INSTANCE:'idle-'+process.pid+'-'+i,
    HERALD_DATA:data,HERALD_KEY:key,HERALD_PROFILE:JSON.stringify({extensions:[],network:{ownerWrite:true}}),
    HERALD_PORT:'0',HERALD_BROKER_HOST:'127.0.0.1',HERALD_BROKER_PORT:String(27100+i),
    HERALD_GW_INTERNAL:'127.0.'+(1+2*Math.floor(i/254))+'.'+(i%254+1),
    HERALD_GW_GUEST:'127.0.'+(2+2*Math.floor(i/254))+'.'+(i%254+1)};
   if(process.argv.includes('--low-memory'))env.HERALD_LOW_MEMORY='1';
   if(headless)env.HERALD_MODULES=plan;
   const start=performance.now();
   const child=fork('core/main.ts',[],{env,execArgv,stdio:['ignore','ignore','ignore','ipc']});
   processes.push(child);
   const signal=AbortSignal.timeout(20000);
   const [{dashboardURL}]=await Promise.race([
    once(child,'message',{signal}),once(child,'exit').then(()=>{throw Error('Control service exited during startup');}),
   ]);
   for(;;){
    const health=await fetch(dashboardURL+'/health',{signal}).then(res=>res.json());
    if(health.components?.failedPlugins)throw Error('Component startup failed');
    if(health.ok)break;
    await delay(100);
   }
   readyMs.push(Math.round(performance.now()-start));
  }
  await delay(6000);
  const samples=processes.map((child,i)=>{
   const fields=readFileSync('/proc/'+child.pid+'/smaps_rollup','utf8');
   const mib=name=>Math.round(Number(fields.match(new RegExp('^'+name+':\\s+(\\d+)','m'))[1])/102.4)/10;
   return {readyMs:readyMs[i],pssMiB:mib('Pss'),rssMiB:mib('Rss')};
  });
  const pss=samples.map(row=>row.pssMiB);
  console.log(JSON.stringify({node:process.version,arch:process.arch,execArgv,headless,count,phase,
   medianPssMiB:median(pss),medianReadyMs:median(readyMs),
   totalPssMiB:Math.round(pss.reduce((a,b)=>a+b,0)),samples}));
 } finally {
  await Promise.all(processes.map(stop));
 }
}
try {
 await measure('initial');
 if(cache||process.argv.includes('--restart'))await measure('restart');
} finally {
 rmSync(root,{recursive:true,force:true});
}
