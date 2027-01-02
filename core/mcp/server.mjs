import http from 'node:http';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {profile} from '../profile.mjs';
import {coreTools,webSearchTool,ORDER} from '../../prompts/tools.mjs';
const localePick = (locale, en, cn, hk, tw = hk) =>
 locale === 'en' ? en : locale === 'zh-TW' ? tw : locale === 'zh-HK' ? hk : cn;
const english = profile.defaultLocale === 'en';
const loc = (en, cn, hk, tw = hk) => localePick(profile.defaultLocale, en, cn, hk, tw);
const READ_ONLY_DEDUP=new Set(['read_guide','knowledge','company_context','recall','web_search','list_skills','read_skill']);
function canonicalize(v){
 if(v===null||typeof v!=='object')return JSON.stringify(v);
 if(Array.isArray(v))return '['+v.map(canonicalize).join(',')+']';
 const keys=Object.keys(v).sort();
 return '{'+keys.map(k=>JSON.stringify(k)+':'+canonicalize(v[k])).join(',')+'}';
}
function isReadOnlyDedup(name,args){
 if(READ_ONLY_DEDUP.has(name))return true;
 if(name==='github'||name==='gitlab')return !args?.action||args.action==='get';
 return false;
}
// Only adjacent, identical results constitute a loop. A write, a different lookup, or a
// pause lets the next call see fresh data. Skipped calls never extend the cooldown.
export function createToolGuard({
 failShortCircuitAt = 3, dedupAt = 3, consecutiveFailHintAt = 4,
 windowMs = 30_000, now = Date.now, locale = profile.defaultLocale,
} = {}) {
 const en = locale === 'en';
 let last, streak;
 const keyOf = (name, args) => name + ':' + canonicalize(args || {});
 function recent(entry) {
  return entry && now() - entry.at < windowMs;
 }
 function remember(name, args, error) {
  const key = keyOf(name, args);
  const count = recent(last) && last.key === key && last.error === error ? last.count + 1 : 1;
  last = {key, error, count, at: now()};
  return count;
 }
 return {
  before(name, args) {
   if (!recent(last) || last.key !== keyOf(name, args)) {
    last = undefined;
    return null;
   }
   const n = last.count + 1;
   if (last.error !== null && n >= failShortCircuitAt) {
    return {content: [{type: 'text', text: localePick(locale,
     `[Loop guard] Blocked identical retry #${n} for ${name}. ${last.error.slice(0, 200)}. Check the cause or try another approach.`,
     `【防循环】已拦截对 ${name} 的第 ${n} 次相同参数重试：${last.error.slice(0, 200)}。请检查原因或改用其他方法。`,
     `【防循環】已攔截對 ${name} 的第 ${n} 次相同參數重試：${last.error.slice(0, 200)}。請檢查原因或改用其他方法。`,
    )}], isError: true};
   }
   if (last.error === null && n >= dedupAt && isReadOnlyDedup(name, args)) {
    return {content: [{type: 'text', text: localePick(locale,
     `[Loop guard] ${name} has already answered this query. Reuse the previous result or try again later.`,
     `【防循环】${name} 已连续返回相同查询的结果，请复用已有结果或稍后再查。`,
     `【防循環】${name} 已連續返回相同查詢的結果，請複用已有結果或稍後再查。`,
     `【防循環】${name} 已連續回傳相同查詢的結果，請複用已有結果或稍後再查。`,
    )}], isError: false};
   }
   return null;
  },
  afterError(name, args, message) {
   const msg = String(message || '');
   const count = remember(name, args, msg);
   const failures = recent(streak) && streak.name === name ? streak.failures + 1 : 1;
   streak = {name, failures, at: now()};
   const hints = [];
   if (count === failShortCircuitAt - 1) hints.push(localePick(locale,
    `[Loop guard] ${name} failed ${count} times in a row. Check the arguments or try another approach.`,
    `【防循环】${name} 已连续失败 ${count} 次，请检查参数或换方法。`,
    `【防循環】${name} 已連續失敗 ${count} 次，請檢查參數或換方法。`,
   ));
   if (failures >= consecutiveFailHintAt) hints.push(localePick(locale,
    `[Hint] ${name} failed ${failures} times in a row. Check the tool description or report the blocker.`,
    `【提示】${name} 已连续失败 ${failures} 次，请检查工具说明或报告卡点。`,
    `【提示】${name} 已連續失敗 ${failures} 次，請檢查工具說明或回報卡點。`,
   ));
   return [msg, ...hints].join('\n');
  },
  afterOk(name, args) {
   streak = undefined;
   if (isReadOnlyDedup(name, args)) remember(name, args, null);
   else last = undefined;
  },
 };
}
if(process.env.HERALD_MCP_CONFIG){
const config=JSON.parse(process.env.HERALD_MCP_CONFIG);
// Plain http instead of fetch: fetch gives up on responses slower than 300s, and some tools (git sync through a
// slow proxy, large uploads) legitimately take longer.
// The control service restarts in place (deploys) while tasks keep running: a refused connection means the request never
// arrived, so it is retried for up to three minutes; anything else is returned as is (no double execution).
async function call(path,body){for(let i=0;;i++){try{return await callOnce(path,body);}catch(e){if(e?.code!=='ECONNREFUSED'||i>=90)throw e;await new Promise(r=>setTimeout(r,2000));}}}
function callOnce(path,body,method='POST'){const payload=method==='GET'?'':JSON.stringify(body||{}),u=new URL(config.broker+path);
 return new Promise((resolve,reject)=>{const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname,method,headers:{authorization:`Bearer ${config.token}`,...(method==='GET'?{}:{'content-type':'application/json','content-length':Buffer.byteLength(payload)})}},res=>{let raw='';res.setEncoding('utf8');res.on('data',c=>{raw+=c;});res.on('end',()=>{let d;try{d=JSON.parse(raw||'{}');}catch{return reject(Error(loc('The tool returned invalid JSON.','工具返回格式错误','工具返回格式錯誤','工具回傳格式錯誤')));}if(res.statusCode>=400)return reject(Error(d.error||loc('Tool execution failed.','工具执行失败','工具執行失敗')));resolve(d);});});
  req.on('error',reject);req.setTimeout(0);req.end(payload);});}
// Claude Code refuses an MCP result over ~25k tokens ("exceeds maximum allowed tokens"; about 50k characters of
// Chinese-heavy JSON can be enough). Results are cut to a budget counted in ASCII characters, where
// a non-ASCII character (Chinese) counts as four: about 60k ASCII or 15k Chinese characters. The head is kept.
const RESULT_BUDGET=60000;
const NON_ASCII_WEIGHT=4;
function capped(s){
 let used=0;
 for(let i=0;i<s.length;i++){
  used+=s.charCodeAt(i)<128?1:NON_ASCII_WEIGHT;
  if(used>RESULT_BUDGET){
   let cut=Math.max(0,i-200);
   if(cut>0&&s.charCodeAt(cut)>=0xDC00&&s.charCodeAt(cut)<=0xDFFF)cut--;
   const head=s.slice(0,cut);
   return loc(
    `${head}\n…[Truncated. The full result has ${s.length} characters. Narrow the time range, adjust the keywords, reduce the limit or use pagination.]`,
    `${head}\n…[已截断：结果共 ${s.length} 字符，只保留了开头；缩小查询范围（时间、关键词、limit、分页）再查]`,
    `${head}\n…[已截斷：結果共 ${s.length} 字元，只保留了開頭；縮小查詢範圍（時間、關鍵詞、limit、分頁）再查]`,
    `${head}\n…[已截斷：結果共 ${s.length} 字元，只保留了開頭；縮小查詢範圍（時間、關鍵字、limit、分頁）再查]`,
   );
  }
 }
 return s;
}
const text=d=>({content:[{type:'text',text:capped(typeof d==='string'?d:JSON.stringify(d))}]});
const baseTools=coreTools();
const server=new Server({name:'herald',version:'0.4.0'},{capabilities:{tools:{}}});
// Extensions (server/extensions.ts): the tools this task may call (with MCP-only entries that forward to them), extra
// owner_config actions, and whether a web search backend exists. Asked once at startup; without an answer the core tools still work.
let ext={tools:[],ownerActions:[],webSearch:false};
for(let i=0;i<90;i++){try{ext=await callOnce('/tools',null,'GET');break;}catch(e){if(e?.code!=='ECONNREFUSED')break;await new Promise(r=>setTimeout(r,2000));}}
const extTools=new Map((ext.tools||[]).filter(t=>t.mcp!==false).map(t=>[t.name,t]));
const ownerTool=baseTools.find(t=>t.name==='owner_config');
// Extension actions and friend ops: named after the core ones, their arguments added to the schema (core ones win).
const newActions=(ext.ownerActions||[]).filter(a=>!ownerTool?.inputSchema.properties.action.enum.includes(a.name));
const cliUserOps=ext.cliUserOps ?? ext.friendOps ?? [];
const describe=(list,prefix='')=>list.map(item=>english
 ? `${prefix}${item.name} (${item.description})`
 : `${prefix}${item.name}（${item.description}）`).join(english?', ':'；');
if(ownerTool&&(newActions.length||cliUserOps.length)){
 const props=ownerTool.inputSchema.properties;
 if(cliUserOps.length)ownerTool.description+=loc(` Additional CLI account operations include ${describe(cliUserOps,'op=')}.`,`命令行账号操作另有 ${describe(cliUserOps,'op=')}。`,`命令行帳戶操作另有 ${describe(cliUserOps,'op=')}。`,`命令列帳號操作另有 ${describe(cliUserOps,'op=')}。`);
 if(newActions.length)ownerTool.description+=loc(` Extension actions include ${describe(newActions)}.`,`扩展：${describe(newActions)}。`,`擴充功能：${describe(newActions)}。`);
 props.action.enum.push(...newActions.map(a=>a.name));
 for(const x of [...cliUserOps,...newActions])for(const [k,v] of Object.entries(x.params||{}))if(!props[k])props[k]=v;
 if(newActions.length)ownerTool.inputSchema.additionalProperties=true;
}
// Sections extensions serve in the read tools (company_context, task_history, herald_ops): added to the enum and named.
const SECTION_TOOLS={context:['company_context','section'],history:['task_history','section'],ops:['herald_ops','action']};
for(const [kind,[name,key]] of Object.entries(SECTION_TOOLS)){
 const tool=baseTools.find(t=>t.name===name),list=(ext.sections||{})[kind]||[];
 const field=tool?.inputSchema.properties[key];
 if(!field||!list.length)continue;
 field.enum.push(...list.map(s=>s.name).filter(n=>!field.enum.includes(n)));
 tool.description+=loc(` Extensions support ${describe(list,key+'=')}.`,`扩展：${describe(list,key+'=')}。`,`擴充功能：${describe(list,key+'=')}。`);
}
// Executors without a hosted web search get one backed by the control service when an extension provides it;
// an executor can drop tools it has natively.
if(config.webSearch&&ext.webSearch)baseTools.push(webSearchTool);
// A guest task lists only the core tools it may call (the control service says which).
if(Array.isArray(ext.coreTools))for(let i=baseTools.length-1;i>=0;i--)if(!ext.coreTools.includes(baseTools[i].name))baseTools.splice(i,1);
for(const t of extTools.values())if(!baseTools.some(b=>b.name===t.name))baseTools.push({name:t.name,description:t.description,inputSchema:t.inputSchema});
// The order the model has always seen for the core tools. An extension tool goes right after the tool its `after` names
// (chains resolve over a few passes); the others keep their order before web_search.

for(let pass=0;pass<4;pass++)for(const t of extTools.values())if(t.after&&!ORDER.includes(t.name)&&ORDER.includes(t.after))ORDER.splice(ORDER.indexOf(t.after)+1,0,t.name);
const rank=t=>t.name==='web_search'?1e4:ORDER.includes(t.name)?ORDER.indexOf(t.name):5e3;
const tools=baseTools.map((t,i)=>[t,i]).sort((a,b)=>rank(a[0])-rank(b[0])||a[1]-b[1]).map(([t])=>t).filter(t=>!(config.exclude||[]).includes(t.name));
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools}));
const guard=createToolGuard();
server.setRequestHandler(CallToolRequestSchema,async request=>{
 const args=request.params.arguments||{},name=request.params.name;
 const blocked=guard.before(name,args);
 if(blocked)return blocked;
 try{
  const dispatch=async()=>{
   if(name==='bash'){const r=await call('/shell',{command:args.command,timeoutSeconds:args.timeoutSeconds||120});return {...text(r),isError:r.exitCode!==0};}
   if(name==='read_guide'||name==='knowledge'||name==='task_history'){const path={read_guide:'/guide',knowledge:'/knowledge/read',task_history:'/task-history'}[name];return text(await call(path,args));}
   if(name==='view_image'){const r=await call('/image',{path:args.path});return {content:[{type:'image',mimeType:r.mimeType,data:r.data}]};}
   if(name==='company_context')return text(await call('/company-context',args));
   if(name==='list_skills'||name==='read_skill'){return text(await call('/skills',name==='read_skill'?{name:args.name}:{}));}
   if(name==='web_search')return text(await call('/web-search',args));
   if(name==='recall')return text(await call('/recall',args));
   if(name==='lark')return text(await call('/tool',{tool:'lark',args:args.args,spaceId:args.spaceId}));
   if(name==='send_message')return text(await call('/send',args));
   if(name==='unsend')return text(await call('/unsend',args));
   if(name==='transfer')return text(await call('/transfer',args));
   if(name==='usage')return text(await call('/usage',args));
   if(name==='owner_config')return text(await call('/owner-config',args));
   if(name==='git_remote')return text(await call('/tool',{tool:'git',...args}));
   if(name==='inbox')return text(await call('/inbox',args));
   if(name==='schedule_wake')return text(await call('/schedule',args));
   if(name==='remember')return text(await call('/knowledge',args));
   if(name==='request_work')return text(await call('/request',args));
   if(name==='gitlab')return text(await call('/tool',{...args,tool:'gitlab'}));
   if(name==='herald_ops')return text(await call('/tool',{...args,tool:'ops'}));
   if(name==='github')return text(await call('/tool',{...args,tool:'github'}));
   // An extension tool goes to the broker under its own name; an MCP-only entry under the tool it forwards to, or (dispatch)
   // under the tool its own `tool` argument picks (one entry in front of several tools).
   if(extTools.has(name)){const t=extTools.get(name),body=t.dispatch?args:{...args,tool:t.forward||name};const r=await call('/tool',body);return t.mcpResult?r:text(r);}
   throw Error(loc('Unknown tool.','未知工具','未知工具'));
  };
  const res=await dispatch();
  if(res?.isError){
   const errTxt=res?.content?.find?.(c=>c.type==='text')?.text||'';
   const annotated=guard.afterError(name,args,errTxt);
   return {...res,content:[{type:'text',text:annotated}]};
  }
  guard.afterOk(name,args);
  return res;
 }catch(e){
  return {content:[{type:'text',text:guard.afterError(name,args,e.message)}],isError:true};
 }
});
await server.connect(new StdioServerTransport());
}
