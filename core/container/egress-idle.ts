// Only the explicitly labelled proxies of this installation can be parked.
// Docker keeps the CA volume, mode, networks and resource limits on restart.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {connect} from 'node:net';
import {instance} from '../instance.ts';

type Mode = 'read' | 'owner';
const execute = promisify(execFile);
async function docker(...args:string[]) {
 const {stdout}=await execute('docker',args,{timeout:15000,maxBuffer:65536});
 return stdout.trim();
}
async function listening(host:string) {
 return new Promise<boolean>(resolve=>{
  const socket=connect({host,port:8080});
  const done=(ok:boolean)=>{socket.destroy();resolve(ok);};
  socket.setTimeout(500,()=>done(false));
  socket.once('connect',()=>done(true));
  socket.once('error',()=>done(false));
 });
}

export function idleProxies(seconds:number, busy:()=>boolean, run=docker, probe=listening) {
 if (!Number.isInteger(seconds) || seconds<30 || seconds>86400) throw Error('egressIdleSeconds must be 30–86400');
 const starting=new Map<Mode,Promise<void>>();
 let stopping:Promise<void>|undefined;
 let timer:NodeJS.Timeout|undefined;
 let closed=false;
 const label=(mode:Mode)=>instance.prefix+':'+mode;
 const arm=()=>{
  clearTimeout(timer);
  if (!closed) timer=setTimeout(()=>void park().catch(()=>{
   console.error('[egress] could not park idle proxies');
   arm();
  }),seconds*1000).unref();
 };
 async function stopIdle(){
  if (busy() || starting.size) return arm();
  // Detached workers can outlive the host driver, including during recovery.
  if (await run('ps','-q','--filter','label='+instance.prefix+'.task')) return arm();
  const ids=await run('ps','-q','--no-trunc','--filter','label=io.herald.egress='+label('read'));
  const owner=await run('ps','-q','--no-trunc','--filter','label=io.herald.egress='+label('owner'));
  const targets=[ids,owner].filter(Boolean);
  if (busy() || starting.size) return arm();
  if (targets.length && targets.every(id=>/^[0-9a-f]{64}$/.test(id))) await run('stop','-t','5',...targets);
 }
 function park(){
  if (!stopping) stopping=stopIdle().finally(()=>{stopping=undefined;});
  return stopping;
 }
 async function wake(mode:Mode) {
  if (stopping) await stopping;
  const name=instance.prefix+(mode==='owner'?'-egress-owner':'-egress');
  const format='{{.Id}} {{index .Config.Labels "io.herald.egress"}} {{.State.Running}}';
  const [id,tag,running]=(await run('inspect','--type','container','--format',format,name)).split(' ');
  if (!/^[0-9a-f]{64}$/.test(id) || tag!==label(mode)) throw Error('Unexpected egress container: '+name);
  if (running!=='true') await run('start',id);
  const host=mode==='owner'?instance.proxyOwner:instance.proxy;
  const deadline=Date.now()+15000;
  do {
   if (await probe(host)) return;
   await delay(150);
  } while(Date.now()<deadline);
  throw Error('Egress proxy did not become ready: '+name);
 }
 arm();
 return {
  ensure(mode:Mode) {
   const prior=starting.get(mode);
   if (prior) return prior;
   const work=wake(mode).finally(()=>{starting.delete(mode);arm();});
   starting.set(mode,work);
   return work;
  },
  close(){closed=true;clearTimeout(timer);},
 };
}
