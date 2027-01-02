// Enable before loading TypeScript. Keep compiled code local to the control
// process, outside sandbox mounts and backups. Node validates cache entries.
import {enableCompileCache, constants} from 'node:module';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';

const data=process.env.HERALD_DATA;
if(data && process.env.HERALD_LOW_MEMORY==='1' && process.env.NODE_DISABLE_COMPILE_CACHE!=='1'){
 // The store normally creates control with 0700, but this preload runs first.
 const cache=join(data,'control','compile-cache');
 try{
  mkdirSync(cache,{recursive:true,mode:0o700});
  if(enableCompileCache(cache).status===constants.compileCacheStatus.FAILED)
   console.warn('[startup] Node compile cache unavailable, continuing without it');
 }catch{
  console.warn('[startup] Cannot create the compile cache, continuing without it');
 }
}
