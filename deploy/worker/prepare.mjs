import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {AGENT,OWNER,TZ} from '/opt/worker/core/profile.mjs'; // container path (mounted by the scheduler)
let raw='';for await(const b of process.stdin)raw+=b;const task=JSON.parse(raw);
mkdirSync('/session/home',{recursive:true});
writeFileSync('/session/context.json',JSON.stringify(task.knowledge,null,2));
writeFileSync('/session/continuity.json',JSON.stringify(task.continuity||{},null,2));
writeFileSync('/tmp/herald-task.json',JSON.stringify({broker:task.broker,token:task.token}),{mode:0o600});

writeFileSync('/session/index.json',JSON.stringify({identity:AGENT,owner:OWNER,timezone:TZ,now:new Date().toISOString(),workspace:task.space,mode:task.mode,executor:task.executor,audience:task.audience,chat:task.chat||null,notes:'/session/notes.md（本会话笔记，跨轮保留）',continuity:'/session/continuity.json',guides:task.guides,knowledge:task.knowledge,skills:(task.skills||[]).map(s=>({id:s.id,name:s.name,path:s.path}))},null,2));
if(!existsSync('/session/notes.md'))writeFileSync('/session/notes.md','# 会话笔记\n\n');
