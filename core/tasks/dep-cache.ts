// A cache may contain private downloads or executable code. The top-level
// pools are disk budgets, not access boundaries. Only one scope is mounted.
import {chmodSync, chownSync, existsSync, lstatSync, mkdirSync, utimesSync} from 'node:fs';
import {join} from 'node:path';
import {hash,root} from '../store.ts';
import {requestSource,taskAuthority,taskOrigin} from '../access/authority.ts';

export type CachePool='private'|'shared'|'guest';
export const cachePool=(space:string):CachePool=>space==='private'?'private':space==='guest'?'guest':'shared';
const MOUNT='/cache';
// Leave homes that can contain credentials, config or startup code (Cargo,
// Gradle, Keras, etc.) under the session's own HOME.
const CACHE_ENV:Record<string,string>={
 // Go
 GOMODCACHE:'go/mod',
 GOCACHE:'go/build',
 // JS / TS / Node / Deno / Browser runtimes
 npm_config_cache:'npm',
 npm_config_store_dir:'pnpm',
 PNPM_STORE_DIR:'pnpm',
 YARN_CACHE_FOLDER:'yarn',
 BUN_INSTALL_CACHE_DIR:'bun',
 COREPACK_HOME:'corepack',
 NODE_COMPILE_CACHE:'node-compile',
 DENO_DIR:'deno',
 PLAYWRIGHT_BROWSERS_PATH:'ms-playwright',
 PUPPETEER_CACHE_DIR:'puppeteer',
 CYPRESS_CACHE_FOLDER:'cypress',
 ELECTRON_CACHE:'electron',
 // Python package & tool caches
 PIP_CACHE_DIR:'pip',
 UV_CACHE_DIR:'uv',
 UV_PYTHON_INSTALL_DIR:'uv-python',
 UV_TOOL_DIR:'uv-tools',
 POETRY_CACHE_DIR:'poetry',
 PDM_CACHE_DIR:'pdm',
 HATCH_CACHE_DIR:'hatch',
 CONDA_PKGS_DIRS:'conda/pkgs',
 RUFF_CACHE_DIR:'ruff',
 MYPY_CACHE_DIR:'mypy',
 PYTEST_CACHE_DIR:'pytest',
 PRE_COMMIT_HOME:'pre-commit',
 // ML / Scientific caches (hub/datasets/models/JIT kernels only — no credentials)
 TORCH_HOME:'torch',
 HF_HUB_CACHE:'huggingface/hub',
 HF_DATASETS_CACHE:'huggingface/datasets',
 HF_ASSETS_CACHE:'huggingface/assets',
 SENTENCE_TRANSFORMERS_HOME:'sentence-transformers',
 TIMM_CACHE_DIR:'timm',
 TIKTOKEN_CACHE_DIR:'tiktoken',
 NLTK_DATA:'nltk',
 SCIKIT_LEARN_DATA:'scikit-learn',
 NUMBA_CACHE_DIR:'numba',
 TRITON_CACHE_DIR:'triton',
 CUPY_CACHE_DIR:'cupy',
 JAX_COMPILATION_CACHE_DIR:'jax',
 MPLCONFIGDIR:'matplotlib',
 // Native / Systems / Academic toolchains
 RUSTUP_HOME:'rustup',
 CCACHE_DIR:'ccache',
 SCCACHE_DIR:'sccache',
 R_LIBS_USER:'r-libs',
 JULIA_DEPOT_PATH:'julia',
 ELAN_HOME:'elan',
 COMPOSER_CACHE_DIR:'composer',
 NUGET_PACKAGES:'nuget',
 FONTCONFIG_CACHE:'fontconfig',
 XDG_CACHE_HOME:'xdg',
};
// Old unsplit directories are retained for normal disk-pressure cleanup only.
export const cachePools=()=>['private','shared','guest'] as const;
export const cacheRoots=(pool:CachePool)=>({
 legacy:join(root,'cache',pool),
 worker:join(root,'cache','workers-'+pool),
 driver:join(root,'control','driver-cache-'+pool),
});

function scopeKey(space:string,task?:any){
 const o=taskOrigin(task);
 const isolated=o.test||o.ownerAnswerId||o.internal||o.background||task?.mode==='distill';
 const source=o.platform||(o.cli?'cli':'');
 const actor=o.cliUser||o.teamUserId||o.userId||o.senderId;
 // Shared threads, private chats and group requests have different readers.
 // No principal (e.g. a system job) means no reuse beyond the session.
 const subject=isolated||!actor||source==='hook'
  ? ['session',task?.session_key||task?.id]
  : [source,o.appId,actor,o.senderId,o.chatId,o.sharedThread?o.webThread:null,!!o.isPrivate,!!o.isOwner];
 return hash(JSON.stringify([space,requestSource(task),taskAuthority(task),...subject]));
}

function ensureCacheDir(base:string,key:string,host:boolean):string|null{
 const dir=join(base,key);
 try{
  mkdirSync(base,{recursive:true,mode:0o700});
  if(!lstatSync(base).isDirectory())return null;
  const created=mkdirSync(dir,{recursive:true,mode:0o700});
  if(!lstatSync(dir).isDirectory())return null;
  if(created&&!host){
   if(process.getuid?.()===0)chownSync(dir,10001,10001);
   chmodSync(dir,0o770);
  }
  // Contents can be reused without modifying the top directory.
  if(!created){const at=new Date();utimesSync(dir,at,at);}
  return dir;
 }catch{return null;} // Caching is optional, including on a read-only filesystem.
}

export function depCacheArgs(space:string,task?:any):string[]{
 if(taskOrigin(task).connectionGrantId)return [];
 const dir=ensureCacheDir(cacheRoots(cachePool(space)).worker,scopeKey(space,task),false);
 if(!dir)return [];
 const sharedPw=existsSync(join(root,'tools','ms-playwright'));
 const env=Object.entries(CACHE_ENV).flatMap(([k,sub])=>[
  '-e',
  k==='PLAYWRIGHT_BROWSERS_PATH'&&sharedPw?`${k}=/opt/tools/ms-playwright`:`${k}=${MOUNT}/${sub}`,
 ]);
 return ['-v',`${dir}:${MOUNT}:rw`,...env];
}

/** Only the host sees this key. A resumed session may have changed authority. */
export function driverCacheKey(space:string,task:any,sessionKey:string):string|null{
 if(taskOrigin(task).connectionGrantId)return null;
 return hash(JSON.stringify([sessionKey,scopeKey(space,task)]));
}

/** Host-only paths, never shared with container mounts or included in workspace snapshots. */
export function depCacheHostEnv(space:string,key?:string|null):Record<string,string>{
 if(key===null)return {};
 const dir=ensureCacheDir(cacheRoots(cachePool(space)).driver,hash(JSON.stringify([space,key])),true);
 if(!dir)return {};
 const sharedPwDir=join(root,'tools','ms-playwright');
 const sharedPw=existsSync(sharedPwDir);
 const out:Record<string,string>={};
 for(const [k,sub] of Object.entries(CACHE_ENV)){
  out[k]=k==='PLAYWRIGHT_BROWSERS_PATH'&&sharedPw?sharedPwDir:join(dir,sub);
 }
 return out;
}
