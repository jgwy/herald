// Antigravity CLI (`agy`) as a Herald harness. Runs inside the task container (the sandbox); its model calls go to the
// control service's Gemini relay (/gemini/…, which adds the real key and records usage), so no provider credential ever
// enters the container. Herald's own tools come from the same MCP server every harness uses.
// Mounted at /opt/worker/harnesses/antigravity/; the rules and profile are the core's.
// Experimental: agy's stream-json events are read tolerantly (Claude Code's result/assistant shape, or a
// final message), since their schema is not documented.
// Reads the task as JSON on stdin; writes /session files and agy's HOME (rules, settings, MCP config), runs `agy -p`,
// and posts the final (or last) assistant text as /result (or /failure).
import {systemFor,sessionSystem} from '/opt/worker/prompts/index.mjs';
import {AGENT,OWNER,TZ} from '/opt/worker/core/profile.mjs';
import {notes} from './notes.mjs';
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,mkdirSync,rmSync} from 'node:fs';

let raw='';
// The task comes as a file (detached container, core/tasks/scheduler.ts) or, from older control services, on stdin.
if(process.env.HERALD_INPUT){
 raw=readFileSync(process.env.HERALD_INPUT,'utf8');
 rmSync(process.env.HERALD_INPUT,{force:true});
}else for await(const chunk of process.stdin)raw+=chunk;
const task=JSON.parse(raw);
// A refused connection means the control service is restarting (a deploy): the request never arrived, so it is safe
// to send again. Retried with backoff for up to two minutes; any other failure is reported at once.
const BROKER_RETRY_MS=120000;
async function brokerFetch(url,opts){
 const until=Date.now()+BROKER_RETRY_MS;
 for(let wait=1000;;wait=Math.min(wait*2,10000)){
  try{return await fetch(url,opts);}catch(e){
   if((e?.cause?.code||e?.code)!=='ECONNREFUSED'||Date.now()+wait>until)throw e;
   await new Promise(r=>setTimeout(r,wait));
  }
 }
}
/** A control-service call: POST with a JSON body, or GET without one. */
const call=async(path,body)=>{
 const r=await brokerFetch(task.broker+path,{
  method:body?'POST':'GET',
  headers:{authorization:`Bearer ${task.token}`,...(body?{'content-type':'application/json'}:{})},
  body:body?JSON.stringify(body):undefined,
 });
 const d=await r.json();
 if(!r.ok)throw new Error(d.error||'控制服务请求失败');
 return d;
};
const checkpoint=(kind,text)=>call('/checkpoint',{executor:'antigravity',kind,text}).catch(()=>{});

// agy keeps its settings, rules, MCP config and conversations under HOME/.gemini: one HOME per conversation.
const home='/session/antigravity',gem=`${home}/.gemini`;
for(const d of [`${gem}/antigravity-cli`,`${gem}/config`,'/session/home'])mkdirSync(d,{recursive:true});
writeFileSync('/tmp/herald-task.json',JSON.stringify({broker:task.broker,token:task.token}),{mode:0o600});
const index={
 identity:AGENT,owner:OWNER,timezone:TZ,now:new Date().toISOString(),workspace:task.space,mode:task.mode,executor:'antigravity',
 audience:task.audience,chat:task.chat||null,notes:'/session/notes.md',continuity:'/session/continuity.json',guides:task.guides,knowledge:task.knowledge,
};
writeFileSync('/session/index.json',JSON.stringify(index,null,2));
writeFileSync('/session/continuity.json',JSON.stringify(task.continuity||{},null,2));
if(!existsSync('/session/notes.md'))writeFileSync('/session/notes.md','# 会话笔记\n\n');

// Rules: the session keeps the system prompt it started with; later rule changes follow the message (as for every harness).
const convFile=`${home}/conversation.json`,resume=existsSync(convFile);
const rules=`${systemFor(task)}\n\n${notes(task,{AGENT})}\n`;
const {system,update}=sessionSystem(rules,`${home}/system.json`,!resume);
writeFileSync(`${gem}/AGENTS.md`,system);
// Gemini API key mode (no Google login, no keyring); every tool allowed inside this container, which is the sandbox.
const settings={modelProvider:'gemini',toolPermission:'always-proceed',enableAutoUpdate:false,telemetry:{enabled:false}};
writeFileSync(`${gem}/antigravity-cli/settings.json`,JSON.stringify(settings,null,1));
const own=Object.fromEntries((task.mcpServers||[]).map(m=>[
 m.name,
 m.url?{serverUrl:m.url,headers:m.headers||{}}:{command:m.command,args:m.args||[],env:m.env||{}},
]));
const heraldMcp={
 command:'node',args:['/opt/herald-mcp/mcp/server.mjs'],
 env:{HERALD_MCP_CONFIG:JSON.stringify({broker:task.broker,token:task.token}),HERALD_PROFILE:process.env.HERALD_PROFILE||''},
};
writeFileSync(`${gem}/config/mcp_config.json`,JSON.stringify({mcpServers:{herald:heraldMcp,...own}},null,1));

const prompt=update?`${task.prompt}\n\n${update}`:task.prompt;
const conv=resume?JSON.parse(readFileSync(convFile,'utf8')).id:null;
const effort=['low','medium','high','xhigh','max'].includes(task.effort)?task.effort:'medium';
const args=[
 '-p',prompt,'--output-format','stream-json','--dangerously-skip-permissions','--disable-slash-commands','--effort',effort,
 ...(task.model?['--model',task.model]:[]),
 ...(conv?['--conversation',conv]:[]),
];
const env={
 ...process.env,HOME:home,TZ,NO_COLOR:'1',GEMINI_API_KEY:task.token,GOOGLE_GEMINI_BASE_URL:`${task.broker}/gemini`,
 PATH:`/opt/tools/antigravity/bin:${process.env.PATH||'/usr/local/bin:/usr/bin:/bin'}`,
};

let stderr='',pending='',finalText='',lastText='',conversation=conv,events=0;
const child=spawn('/opt/tools/antigravity/bin/agy',args,{cwd:'/workspace',env,stdio:['ignore','pipe','pipe']});
process.on('SIGTERM',()=>child.kill('SIGTERM'));
/** The text of a message in any of the shapes seen: a string, a list of parts, or {text} / {content} / {parts}. */
const textOf=m=>{
 if(typeof m==='string')return m;
 if(Array.isArray(m))return m.map(textOf).join('');
 if(m&&typeof m==='object')return m.text??textOf(m.content??m.parts??'');
 return '';
};
/** Checkpoint text limits: assistant messages, tool calls. */
const MESSAGE_CHECKPOINT_CHARS=24000,CALL_CHECKPOINT_CHARS=8000;
const onEvent=e=>{
 const id=e.session_id||e.conversation_id||e.conversationId||e.sessionId;
 if(id)conversation=id;
 if(e.type==='result'){finalText=String(e.result??textOf(e.message)??'');return;}
 if(e.type==='assistant'||e.role==='assistant'||e.type==='message'){
  const t=textOf(e.message??e.content??e);
  if(t.trim()){lastText=t;void checkpoint('assistant',t.slice(0,MESSAGE_CHECKPOINT_CHARS));}
 }
 else if(e.type==='tool_use'||e.type==='tool_call')void checkpoint('tool/call',JSON.stringify(e).slice(0,CALL_CHECKPOINT_CHARS));
};
child.stdout.on('data',b=>{
 pending+=b.toString();
 let n;
 while((n=pending.indexOf('\n'))>=0){
  const line=pending.slice(0,n);
  pending=pending.slice(n+1);
  let e;
  try{e=JSON.parse(line);}catch{continue;}
  events++;
  onEvent(e);
 }
});
child.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-4000);});
const code=await new Promise(r=>child.on('close',r));
if(conversation)writeFileSync(convFile,JSON.stringify({id:conversation}));
const text=(finalText||lastText).trim();
try{
 if(code!==0||!text){
  const tail=stderr.split(task.token).join('[redacted]').slice(-1500)||'没有答复';
  throw new Error(`Antigravity 未完成本轮（退出码 ${code}，事件 ${events}）：${tail}`);
 }
 const schedule=existsSync('/tmp/herald-schedule.json')?JSON.parse(readFileSync('/tmp/herald-schedule.json','utf8')):null;
 await call('/result',{executor:'antigravity',text,sessionId:conversation,schedule,usage:{}});
}catch(error){
 await call('/failure',{error:String(error.message)}).catch(()=>{});
 process.exitCode=1;
}
