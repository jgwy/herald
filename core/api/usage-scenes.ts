// Where the tokens go, by scenario: which kinds of work (group questions, overheard rounds, knowledge distillation,
// friends' CLI requests…) consume the most. Claude Code reports per-task totals in tasks.usage; metered executors' calls are
// metered per call in the usage table. Tokens = new input + cache writes + cache reads + output. usd is Claude's
// API-equivalent price (it runs on a subscription); billed is what metered calls actually cost, per currency (ISO code).
import {db} from '../store.ts';
import {AGENT, localTime} from '../profile.mjs';
import {allHarnesses} from '../harness.ts';

export const SCENES:[string,string][]=[
 ['group','群友请求'],['owner-group','本人在群里'],['owner-dm','本人私聊（含命令行）'],['agent','其他 agent 呼叫'],['listen',`旁听（提到 ${AGENT}/本人）`],
 ['ambient','合并旁听（没人提到）'],['handoff','补交转交'],['cli','朋友命令行'],['dashboard','看板'],['distill','知识整理'],['test','测试'],['dm','他人私聊'],
];
const LABEL=Object.fromEntries(SCENES);

export function sceneOf(t:{mode:string,prompt?:string,origin:any}){
 const o=t.origin||{};
 if(t.mode==='distill'||o.platform==='system')return 'distill';
 if(o.test)return 'test';
 if(String(t.prompt||'').startsWith('【补交】'))return 'handoff';
 if(o.ambient)return 'ambient';
 if(o.implicit)return 'listen';
 if(o.cli)return o.cliUser==='owner'?'owner-dm':'cli';
 if(o.platform==='dashboard')return 'dashboard';
 if(o.senderType==='app')return 'agent';
 if(o.isPrivate)return o.isOwner?'owner-dm':'dm';
 return o.isOwner?'owner-group':'group';
}

type Billed=Record<string,number>;
type Acc={tasks:number,tokens:number,fresh:number,cacheRead:number,output:number,usd:number,billed:Billed};
const acc=():Acc=>({tasks:0,tokens:0,fresh:0,cacheRead:0,output:0,usd:0,billed:{}});
/** Adds per-currency amounts into `into`. */
const addBilled=(into:Billed,from:Billed)=>{for(const [c,v] of Object.entries(from))into[c]=(into[c]||0)+v;};
const add=(a:Acc,n:Acc)=>{a.tasks+=n.tasks;a.tokens+=n.tokens;a.fresh+=n.fresh;a.cacheRead+=n.cacheRead;a.output+=n.output;a.usd+=n.usd;addBilled(a.billed,n.billed);};
const cents=(v:number)=>Math.round(v*100)/100;
const roundBilled=(b:Billed)=>Object.fromEntries(Object.entries(b).filter(([,v])=>v).map(([c,v])=>[c,cents(v)]));

// executors: only these harnesses count (byExecutor always lists all, so the page can offer every one).
export function usageByScene(days:number,executors?:string[]){
 const since=new Date(Date.now()-days*864e5).toISOString();
 // Metered calls (relayed harnesses) per task, their cost per currency.
 const metered=new Map<string,Acc>();
 for(const r of db.prepare("SELECT task_id,currency,sum(input_tokens) i,sum(output_tokens) o,sum(cached_tokens) c,sum(cost) y FROM usage WHERE created>=? AND task_id IS NOT NULL GROUP BY task_id,currency").all(since) as any[]){
  const m=metered.get(r.task_id)??acc();
  add(m,{tasks:0,tokens:(r.i||0)+(r.o||0),fresh:Math.max(0,(r.i||0)-(r.c||0)),cacheRead:r.c||0,output:r.o||0,usd:0,billed:{[r.currency||'?']:Number(r.y)||0}});
  metered.set(r.task_id,m);
 }
 const chats=new Map((db.prepare('SELECT chat_id,name FROM chats').all() as any[]).map(c=>[c.chat_id,c.name]));
 const scenes:Record<string,Acc>={},bySpace:Record<string,Acc>={},byExecutor:Record<string,Acc>={},byChat:Record<string,Acc&{scene:Record<string,number>}>={},byDay:Record<string,Record<string,number>>={};
 const top:any[]=[];
 const rows=db.prepare("SELECT id,space_id,title,prompt,mode,origin,executor,usage,created,updated FROM tasks WHERE (usage IS NOT NULL OR id IN (SELECT DISTINCT task_id FROM usage WHERE created>=?)) AND updated>=?").all(since,since) as any[];
 for(const r of rows){
  let o:any={};try{o=JSON.parse(r.origin||'{}');}catch{}
  const n=acc();n.tasks=1;
  if(r.usage){try{const u=JSON.parse(r.usage),t=u.total||{};const fresh=(t.input_tokens||0)+(t.cache_creation_input_tokens||0);n.fresh+=fresh;n.cacheRead+=t.cache_read_input_tokens||0;n.output+=t.output_tokens||0;n.tokens+=fresh+(t.cache_read_input_tokens||0)+(t.output_tokens||0);n.usd+=Number(u.costUsd)||0;}catch{}}
  const m=metered.get(r.id);if(m){n.tokens+=m.tokens;n.fresh+=m.fresh;n.cacheRead+=m.cacheRead;n.output+=m.output;addBilled(n.billed,m.billed);}
  if(!n.tokens)continue;
  const exec=r.executor||'claude-code';add(byExecutor[exec]??=acc(),n);if(executors?.length&&!executors.includes(exec))continue;
  const scene=sceneOf({mode:r.mode,prompt:r.prompt,origin:o});
  add(scenes[scene]??=acc(),n);add(bySpace[r.space_id]??=acc(),n);
  const chat=o.cli?`命令行 · ${o.cliName||o.cliUser||'朋友'}`:o.platform==='dashboard'?'看板':scene==='distill'?'知识整理':o.chatId?(chats.get(o.chatId)||(o.isPrivate?'私聊':o.chatId)):'其他';
  const c=byChat[chat]??={...acc(),scene:{}};add(c,n);c.scene[scene]=(c.scene[scene]||0)+n.tokens;
  const day=localTime(r.updated,10);(byDay[day]??={})[scene]=((byDay[day]??={})[scene]||0)+n.tokens;
  top.push({id:r.id,title:String(r.title||'').replace(/<at[^>]*>([^<]*)<\/at>/g,'@$1').replace(/\s+/g,' ').slice(0,80),scene,space:r.space_id,chat,executor:r.executor,tokens:n.tokens,fresh:n.fresh+n.output,output:n.output,usd:cents(n.usd),billed:roundBilled(n.billed),created:r.created});
 }
 const list=(m:Record<string,Acc>,label:(k:string)=>string=k=>k)=>Object.entries(m).map(([k,v])=>({key:k,label:label(k),...v,usd:cents(v.usd),billed:roundBilled(v.billed),avg:Math.round(v.tokens/Math.max(1,v.tasks))})).sort((a,b)=>b.tokens-a.tokens);
 const total=acc();for(const v of Object.values(scenes))add(total,v);
 return {
  // Each executor's display name, from the registry (the dashboard has no list of its own).
  harnessLabels:{...Object.fromEntries(allHarnesses().map(h=>[h.id,h.label])),direct:'直连'},
  days,since,executors:executors?.length?executors:null,total:{...total,usd:cents(total.usd),billed:roundBilled(total.billed)},
  scenes:list(scenes,k=>LABEL[k]||k),bySpace:list(bySpace),byExecutor:list(byExecutor),
  byChat:list(byChat).slice(0,12).map(c=>({...c,mainScene:LABEL[Object.entries((byChat[c.key] as any).scene).sort((a:any,b:any)=>b[1]-a[1])[0]?.[0] as string]||''})),
  byDay:Object.entries(byDay).sort(([a],[b])=>a<b?-1:1).map(([day,v])=>({day,...v})),
  top:top.sort((a,b)=>b.tokens-a.tokens).slice(0,15).map(t=>({...t,sceneLabel:LABEL[t.scene]||t.scene})),
  labels:LABEL,
 };
}
