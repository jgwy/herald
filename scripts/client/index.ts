// Fetch-only session client. The supplied transport owns the cookie jar.
export type Locale = 'en'|'zh-CN'|'zh-HK'|'zh-TW';
export type Session = {
 apiVersion:1; version:string; features:string[];
 formats?:{database:string; backup:string; componentManifest:string}; locale:Locale;
 user:{id:string;displayName:string;role:'owner'|'admin'|'member'|'guest';replyLocale:Locale|null};
 readableSpaces:string[]; writableSpaces:string[];
};
export type TaskActivity = {spaceId:string;running:number;queued:number;cursor:string};
export type Task = {id:string; spaceId:string; title:string; status:string; mode:string;
 resultPreview:string|null; created:string; updated:string};
export type TaskQuery = {space?:string;q?:string;kind?:'task'|'notable'|'listen'|'distill'|'silent';
 filter?:'all'|'active'|'owner'|'complete'|'stopped';before?:string;id?:string};
export type TaskRequest = {spaceId:string;title:string;prompt:string;mode?:'work'|'qa';silent?:boolean};
export type Thread = {id:string;title:string;spaceId:string;shared:boolean;pinned:boolean;isMain:boolean;
 canWrite:boolean;canManage:boolean;replyLocale:Locale|null;updated:string;preview:string};
export type Message = {id:string;taskId:string|null;status:string;userText:string;assistantText:string;created:string;updated:string};
export type ChatRequest = {text:string;spaceId?:string;mode?:'work'|'qa';newSession?:boolean;silent?:boolean};
export type Delivery = {taskId:string;threadId:string;spaceId:string;awaitingApproval?:boolean;
 coalesced:false|'notice'|'debounce'|'queued'|'superseded'};
export type DecisionRef = {kind:'task'|'operation'|'question';id:string};
export type Decision = DecisionRef & {taskId:string;spaceId:string;title:string;created:string;summary:string;tool:string|null;options?:string[]};
export type DecisionInput = {id:string;requestId:string} & (
 {kind:'task'|'operation';action:'approve'|'reject'} | {kind:'question';action:'answer';answer:string});
export type DecisionReceipt = DecisionRef & {actorId:string;taskId:string;requestId:string;action:DecisionInput['action'];decidedAt:string};
export type TaskFact = {id:string;taskId:string;spaceId:string;ts:string;type:string;status:string;
 skill:string|null;revision:string|null;tool:string|null;outcome:'done'|'failed'|'unknown'|null;feedback:'up'|'down'|null};
export type ClientOptions = {fetch?:typeof fetch;locale?:Locale;signal?:AbortSignal};

export class HeraldError extends Error {
 readonly status:number;
 readonly code:string;
 constructor(status:number,code:string,message:string) {
  super(message);
  this.name='HeraldError';
  this.status=status;
  this.code=code;
 }
}

function segment(value:string) {
 if(!value || value==='.' || value==='..') throw new TypeError('Invalid resource ID');
 return encodeURIComponent(value);
}

/** Use a trusted service URL. Browsers must call the authenticated host from the same origin. */
export function createClient(base:string|URL, options:ClientOptions={}) {
 const root=new URL(base);
 if (!['https:','http:'].includes(root.protocol) || root.username || root.password || root.search || root.hash) {
  throw new TypeError('Expected an HTTP(S) service URL without credentials, query or fragment');
 }
 root.pathname=root.pathname.replace(/\/+$/,'')+'/api/v1/';
 const send=options.fetch??globalThis.fetch;
 async function request<T>(path:string,query?:object,body?:object):Promise<T> {
  const url=new URL(path,root);
  for(const [key,value] of Object.entries(query??{})) if(value!=null) url.searchParams.set(key,String(value));
  const headers=new Headers({Accept:'application/json'});
  if(options.locale) headers.set('Accept-Language',options.locale);
  if(body) {
   headers.set('Content-Type','application/json');
   headers.set('Origin',root.origin);
  }
  const response=await send(url,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
   redirect:'error',credentials:'same-origin',signal:options.signal});
  let value;
  try {value=await response.json();}
  catch (err) {
   if(!(err instanceof SyntaxError)) throw err;
   throw new HeraldError(response.status,'INVALID_RESPONSE','Expected a JSON response');
  }
  if(!response.ok) throw new HeraldError(response.status,value?.code??'HTTP_'+response.status,
   value?.error??response.statusText);
  return value as T;
 }
 return {
  session:()=>request<Session>('session'),
  tasks:(query?:TaskQuery)=>request<{tasks:Task[];next:{before:string;id:string}|null}>('tasks',query),
  task:(id:string)=>request<Task>('tasks/'+segment(id)),
  submit:(input:TaskRequest)=>request<{id:string;awaitingApproval:boolean}>('tasks',undefined,input),
  control:(id:string,action:'pause'|'resume'|'cancel')=>request<{ok:true}>('tasks/'+segment(id)+'/actions',undefined,{action}),
  threads:()=>request<{threads:Thread[];sharedSpaces:string[]}>('threads'),
  createThread:(input:{title?:string;spaceId?:string;shared?:boolean})=>
   request<Pick<Thread,'id'|'spaceId'|'title'|'shared'>&{created:string}>('threads',undefined,input),
  messages:(id:string,limit?:number)=>request<{threadId:string;messages:Message[]}>('threads/'+segment(id)+'/messages',{limit}),
  send:(id:string,input:ChatRequest)=>request<Delivery>('threads/'+segment(id)+'/messages',undefined,input),
  decisions:(query?:{spaceId?:string;before?:string;limit?:number})=>request<{items:Decision[];next:string|null}>('decisions',query),
  decision:(ref:DecisionRef)=>request<Decision>('decisions/'+segment(ref.kind)+'/'+segment(ref.id)),
  decide:(input:DecisionInput)=>request<DecisionReceipt>('decisions',undefined,input),
  activity:(spaceId:string)=>request<TaskActivity>('activity',{spaceId}),
  events:(query:{spaceId:string;after?:string;limit?:number})=>
   request<{items:TaskFact[];cursor:string;hasMore:boolean}>('events',query),
 };
}
export type HeraldClient = ReturnType<typeof createClient>;
