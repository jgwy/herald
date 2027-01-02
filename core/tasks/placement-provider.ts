// Worker placement is selected once by the operator. Local capacity belongs to
// the scheduler and remains enforced even when no extension is installed.
import {isAbsolute,normalize} from 'node:path';
import {isWorkerSlot,type StartLease} from './start-pool.ts';

export type WorkerNodeHealth = {
 engine:string;
 state:'ready'|'waiting'|'capacity'|'unavailable'|'unknown';
};
export type WorkerMount = Readonly<{source:string;target:string;readOnly:boolean;taskFolder:boolean}>;
export interface WorkerPlacement {
 /** Stable across restarts. The host persists this identifier in the container name. */
 nodeId:string;
 /** Locally provisioned immutable image on the target engine. */
 image:string;
 lease:StartLease;
 /** Only the source is remapped. Return undefined to defer this task to the local host. */
 mapSource:(mount:WorkerMount)=>string|undefined;
}
export interface WorkerPlacementProvider {
 /** Quick predicate. Start asynchronous probes here and call wake when ready. */
 ready(space:string,harness:string,wake:()=>void):boolean;
 /** Reserve capacity only after the host has selected a runnable task. */
 acquire(space:string,harness:string,wake:()=>void):Promise<WorkerPlacement|undefined>;
 /** Identify nodes retained for recovery, including those draining existing tasks. */
 hasNode(nodeId:string):boolean;
 /** Docker CLI connection selector for this node, including during recovery. */
 connection(nodeId:string):Promise<{context:string}|{host:string}>;
 health?():WorkerNodeHealth[];
 withdraw?():void;
 close?():void;
}

export type Placement=WorkerPlacement & {space:string;harness:string};
const idPattern=/^[a-z0-9]{1,48}$/;
const route=/^hw-([a-z0-9]{1,48})--/;
export const isRemoteWorker=(name:string|null|undefined)=>!!name&&route.test(name);
export const remoteWorker=isRemoteWorker;
export const workerNodeId=(name:string)=>route.exec(name)?.[1];
let active:WorkerPlacementProvider|undefined;
export const getPlacementProvider=()=>active;

export function registerPlacementProvider(provider:WorkerPlacementProvider){
 if(active&&active!==provider)throw Error('A worker placement provider is already active');
 for(const key of ['ready','acquire','hasNode','connection','withdraw','health','close'] as const){
  if(['withdraw','health','close'].includes(key)&&provider?.[key]===undefined)continue;
  if(typeof provider?.[key]!=='function')throw Error('Invalid worker placement provider: '+key);
 }
 active=provider;
}

export function selectPlacementProvider(settings:any,extensions:readonly {name:string;workerPlacement?:WorkerPlacementProvider}[]){
 const name=settings?.placementProvider;
 if((name!==undefined||active)&&!settings?.startPool?.maxWorkers)throw Error('Worker placement requires scheduler.startPool.maxWorkers');
 if(name!==undefined){
  const provider=extensions.find(e=>e.name===name)?.workerPlacement;
  if(!provider)throw Error('scheduler.placementProvider must name a loaded worker placement extension');
  registerPlacementProvider(provider);
 }
 if(settings?.remoteNodes?.length&&!active)throw Error('Remote nodes require a configured worker placement provider');
}

// A cleanup hook cannot invalidate a worker that has already started.
function cleanup(action:()=>void){
 try{Promise.resolve(action()).catch(()=>console.error('[placement] cleanup failed'));}
 catch{console.error('[placement] cleanup failed');}
}

export function withdrawPlacement(){
 const provider=active;
 if(provider?.withdraw)cleanup(()=>provider.withdraw!());
}

export function placementHealth(){
 try{
  return (active?.health?.()??[]).map(({engine,state})=>({engine:String(engine),state}));
 }
 catch{return [{engine:'provider',state:'unavailable' as const}];}
}

export function closePlacementProvider(){
 const provider=active;
 active=undefined;
 if(provider?.close)cleanup(()=>provider.close!());
}

export async function reservePlacement(provider:WorkerPlacementProvider,space:string,harness:string,wake:()=>void):Promise<Placement|undefined>{
 const offer=await provider.acquire(space,harness,wake);
 if(!offer)return;
 const lease=offer.lease;
 const release=()=>cleanup(()=>lease.release());
 try{
  if(typeof offer.nodeId!=='string'||!idPattern.test(offer.nodeId)||provider.hasNode(offer.nodeId)!==true||typeof offer.image!=='string'||!/^sha256:[0-9a-f]{64}$/.test(offer.image)||
     typeof offer.mapSource!=='function'||typeof lease?.release!=='function'||lease.valid()!==true||
     (lease.workerSlot!==undefined&&!isWorkerSlot(lease.workerSlot)))
   throw Error('Invalid worker placement reservation');
  return {nodeId:offer.nodeId,image:offer.image,mapSource:mount=>offer.mapSource(mount),space,harness,
   lease:{workerSlot:lease.workerSlot,valid:()=>lease.valid()===true,release}};
 }catch(error){
  if(typeof lease?.release==='function')release();
  throw error;
 }
}

export async function workerArgs(name:string|null|undefined,args:string[]){
 const id=name&&workerNodeId(name);
 if(!id)return args;
 if(active?.hasNode(id)!==true)throw Error('Worker placement unavailable');
 const endpoint=await active.connection(id);
 if('context' in endpoint&&typeof endpoint.context==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/.test(endpoint.context)&&endpoint.context!=='default')
  return ['--context',endpoint.context,...args];
 if('host' in endpoint&&typeof endpoint.host==='string'&&/^ssh:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/.test(endpoint.host))
  return ['--host',endpoint.host,...args];
 throw Error('Invalid worker connection');
}

export function placementMounts(args:string[],placement:WorkerPlacement,folders:readonly {host:string,target:string}[]){
 const result:string[]=[];
 for(let i=0;i<args.length;i++){
  if(args[i]!=='-v'){result.push(args[i]);continue;}
  const match=/^(\/[^:,\r\n"]+):(\/[^:,\r\n"]+):(ro|rw)$/.exec(args[++i]);
  if(!match)throw Error('Unsupported worker mount');
  const [,source,target,mode]=match;
  if(normalize(source)!==source||normalize(target)!==target)throw Error('Invalid worker mount');
  const taskFolder=folders.some(f=>f.host===source&&f.target===target);
  const path=placement.mapSource({source,target,readOnly:mode==='ro',taskFolder});
  if(!path||!isAbsolute(path)||normalize(path)!==path||path==='/'||/[,"\0\r\n]/.test(path))throw Error('Worker mount unavailable');
  result.push('--mount','type=bind,src='+path+',dst='+target+(mode==='ro'?',readonly':''));
 }
 return result;
}
