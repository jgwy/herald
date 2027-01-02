import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fork,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {modulePlan} from '../core/modules.ts';

test('selection is strict and headless hosts retain authentication without a web build',{timeout:30000},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'module-plan-'));
 const plan=join(dir,'modules.json'),key=join(dir,'key');
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 writeFileSync(key,randomBytes(32),{mode:0o600});
 writeFileSync(plan,'{"channels":["a","a"]}');
 assert.throws(()=>modulePlan(plan));
 writeFileSync(plan,'{"dashbord":false}');
 assert.throws(()=>modulePlan(plan));
 writeFileSync(plan,JSON.stringify({dashboard:false,cli:false,channels:[],extensions:[],harnesses:['codex']}));
 const server=createServer();
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const port=server.address().port;
 await new Promise(done=>server.close(done));
 const drain=join(dir,'drain');
 const env={HERALD_DRAIN_FILE:drain,PATH:process.env.PATH,HOME:dir,HERALD_KEY:key,HERALD_DATA:dir,HERALD_MODULES:plan,
  HERALD_PROFILE:'{}',HERALD_INSTANCE:'sample-'+process.pid,HERALD_PORT:'0',HERALD_BROKER_PORT:String(port),
  HERALD_BROKER_HOST:'127.0.0.1',HERALD_GW_INTERNAL:'127.0.1.1',HERALD_GW_GUEST:'127.0.2.1'};
 assert.match(execFileSync(process.execPath,[JSON.parse(readFileSync('package.json','utf8')).scripts.build.split(' ')[1]],{env,encoding:'utf8'}),/Headless/);
 const child=fork('core/main.ts',[],{env,execArgv:[],stdio:['ignore','ignore','pipe','ipc']});
 const exit=once(child,'exit');
 let error='';
 child.stderr.on('data',chunk=>{error=(error+chunk).slice(-900);});
 try {
  const signal=AbortSignal.timeout(18000);
  const [{dashboardURL:base}]=await Promise.race([once(child,'message',{signal}),exit.then(()=>{throw Error(error)})]);
  const get=path=>fetch(base+path,{signal});
  let status;
  do {
   status=await (await get('/health')).json();
   if (!status.ok) await sleep(50);
  } while (!status.ok);
  assert.deepEqual(status.formats,{database:'0.0.1',backup:'0.0.1',componentManifest:'0.0.1'});
  assert.equal(status.components.harnesses,1);
  assert.equal(status.components.extensions,0);
  assert.equal(status.components.channels,0);
  assert.ok(!status.degraded.includes('dashboard'));
  writeFileSync(drain,'');
  const drained=await get('/ready');
  assert.equal(drained.status,503);
  assert.deepEqual(await drained.json(),{ready:false,draining:true});
  assert.equal((await get('/health')).status,200);
  rmSync(drain);
  assert.equal((await (await get('/ready')).json()).draining,false);
  assert.equal((await get('/')).status,404);
  assert.equal((await get('/api/cli/client')).status,404);
  const session=await get('/api/v1/session');
  assert.equal(session.status,401);
  assert.equal((await session.json()).code,'AUTH_REQUIRED');
  assert.equal((await fetch(base+'/api/v1/tasks',{method:'POST',signal})).status,403);
 } finally {
  child.kill('SIGTERM');
  await exit;
 }
});
