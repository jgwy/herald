#!/usr/bin/env node
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {profile} from './core/profile.mjs';
const GH=profile.github?.account||'';
const action=process.argv[2];
const offlineHelp=action==='--help'||action==='-h';
if(offlineHelp||action==='help'||!action){console.log(`使用 JSON stdin 调用：
echo '{"args":["im","+messages-search","--help"]}' | herald-tool lark
echo '{"args":["docs","+fetch","--help"],"spaceId":"公司 ID（仅私人总管可指定）"}' | herald-tool lark
echo '{"title":"中文标题","body":"中文正文","source":"来源","shared":false}' | herald-tool knowledge
echo '{"title":"请求名称","prompt":"需要授权的工作"}' | herald-tool request
echo '{"question":"需要本人回答的问题"}' | herald-tool question
echo '{"at":"ISO 时间","reason":"下次要推进的工作"}' | herald-tool schedule
发消息：echo '{"text":"Markdown 内容，@人用 <at user_id=\"ou_x\">名字</at>","to":"origin|owner","question":false}' | herald-tool send
群消息巡检：echo '{"addressedOnly":true,"since":"ISO 时间"}' | herald-tool inbox
GitLab：echo '{"action":"get","path":"/projects/组%2F仓库/merge_requests"}' | herald-tool gitlab
GitHub${GH?`（${GH}）`:''}：echo '{"action":"get","path":"/repos/${GH||'所有者'}/仓库/pulls","query":{"state":"open"}}' | herald-tool github
指南索引：echo '{}' | herald-tool guide；按 id 读取（省略 id 返回索引）。
知识检索：echo '{"query":"关键词"}' | herald-tool knowledge-search；按 id 用 knowledge-read 读正文。
任务恢复：echo '{}' | herald-tool history 获取当前任务记录索引；可按 checkpointId、section=operations/cloud 查询。
公司信息：echo '{"section":"spaces"}' | herald-tool company 列出可读空间；再传 spaceId 和 section（documents/tasks/messages）读取资料。主工作区全局上下文可跨公司读取，普通公司仅限本公司。
官方技能：echo '{}' | herald-tool skills 列出；echo '{"name":"pdf"}' | herald-tool skills 读取全文。技能脚本位于 /opt/worker/skills；uv 已安装。
所有写操作受当前任务授权约束。飞书 CLI 的 --as 身份由控制服务选择。`);
 if(offlineHelp)process.exit(0);
 // Extension tools this task may call (same names as the MCP tools): their own help lines, then, for the ones without
 // any, echo '{参数}' | herald-tool <名字> with the schema. MCP-only entries (forward/dispatch) are not listed.
 try{const c=JSON.parse(readFileSync('/tmp/herald-task.json','utf8'));const r=await fetch(c.broker+'/tools',{headers:{authorization:`Bearer ${c.token}`}});const d=await r.json();
  const own=(d.tools||[]).filter(t=>!t.forward&&!t.dispatch);
  const help=own.map(t=>t.help).filter(Boolean),more=own.filter(t=>t.help===undefined);
  if(help.length)console.log(help.join('\n'));
  if(more.length)console.log('扩展工具（echo \'{参数 JSON}\' | herald-tool <名字>）：\n'+more.map(t=>`- ${t.name}：${t.description}\n  参数：${JSON.stringify(t.inputSchema?.properties||{})}`).join('\n'));}catch{}
 process.exit(0);}
const cfg=JSON.parse(readFileSync('/tmp/herald-task.json','utf8'));let raw='';for await(const c of process.stdin)raw+=c;const body=JSON.parse(raw||'{}');
const request=async(path,payload)=>{const r=await fetch(cfg.broker+path,{method:payload?'POST':'GET',headers:{authorization:`Bearer ${cfg.token}`,'content-type':'application/json'},body:payload?JSON.stringify(payload):undefined});const d=await r.json();if(!r.ok)throw new Error(d.error);return d;};
try{if(action==='schedule'){const time=new Date(body.at);if(!Number.isFinite(time.getTime())||time.getTime()<=Date.now())throw new Error('唤醒时间必须是未来的 ISO 时间');console.log(JSON.stringify(await request('/schedule',{at:time.toISOString(),reason:String(body.reason||'继续已授权工作')})));}
 else if(['send','inbox'].includes(action))console.log(JSON.stringify(await request('/'+action,body),null,2));
 else if(action==='question'){const q=await request('/question',body);for(;;){await delay(2000);const r=await request('/question/'+q.id);if(r.answer){console.log(r.answer);break;}}}
 else{const path=['knowledge','request'].includes(action)?'/'+action:'/tool';console.log(JSON.stringify(await request(path,path==='/tool'?{...body,tool:action}:body),null,2));}}
catch(e){console.error(e.message);process.exitCode=1;}
