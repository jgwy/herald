// Where the tokens go, by scenario: which kinds of work (group questions, overheard rounds, knowledge distillation,
// members' CLI requests…) consume the most. Claude Code reports per-task totals in tasks.usage; metered executors' calls are
// metered per call in the usage table. Tokens = new input + cache writes + cache reads + output. usd is Claude's
// API-equivalent price (it runs on a subscription); billed is what metered calls actually cost, per currency (ISO code).
import {db} from '../store.ts';
import {taskVisibility, type Actor} from '../auth/guard.ts';
import {AGENT, localTime} from '../profile.mjs';
import {getLocale, t} from '../i18n/server.ts';
import {localizeChinese, type Locale} from '../i18n/shared.ts';
import {allHarnesses} from '../harness.ts';
import {cacheHitRate, cacheReadOf, cacheWriteOf, realAnthropicCostUsd} from '../usage-model.ts';

export const SCENES:[string,string][]=[
 ['group','群友请求'],['owner-group','本人在群里'],['owner-dm','本人私聊（含命令行）'],['agent','其他 agent 呼叫'],['listen',`旁听（提到 ${AGENT}/本人）`],
 ['ambient','合并旁听（没人提到）'],['handoff','补交转交'],['cli','成员命令行'],['dashboard','看板'],['distill','知识整理'],['test','测试'],['dm','他人私聊'],
];
const zhLabels = Object.fromEntries(SCENES);
const enLabels: Record<string, string> = {
 group: 'Group requests', 'owner-group': 'Owner in groups', 'owner-dm': 'Owner messages and CLI',
 agent: 'Other agents', listen: `Mentions of ${AGENT} or the owner`, ambient: 'Background group activity',
 handoff: 'Handoffs', cli: 'Member CLI', dashboard: 'Dashboard', distill: 'Knowledge distillation',
 test: 'Tests', dm: 'Other direct messages',
};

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

const USAGE_CACHE_TTL_MS = 60e3;
const usageCache = new Map<string, {expires: number, value: any}>();

// executors: only these harnesses count (byExecutor always lists all, so the page can offer every one).
const labelsFor = (locale: Locale): Record<string, string> => {
 if (locale === 'en') return enLabels;
 if (locale === 'zh-CN') return zhLabels;
 return Object.fromEntries(SCENES.map(([k, v]) => [
  k,
  k === 'listen' ? localizeChinese('旁听（提到 {agent}/本人）', locale).replace('{agent}', AGENT) : localizeChinese(v, locale),
 ]));
};

export function usageByScene(days:number,executors:string[],actor:Actor){
 const visible = taskVisibility(actor);
 const locale = getLocale();
 const labels = labelsFor(locale);
 // Rankings include task titles. Never share a cached view across visibility scopes.
 const cacheKey = JSON.stringify([locale, days, [...executors].sort(), visible.sql, visible.params]);
 const hit=usageCache.get(cacheKey);
 if(hit&&hit.expires>Date.now())return hit.value;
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
 const rows=db.prepare(`SELECT id,space_id,title,substr(prompt,1,8) prompt,mode,origin,executor,usage,created,updated
  FROM tasks WHERE (usage IS NOT NULL OR id IN (SELECT task_id FROM usage WHERE created>=?))
   AND updated>=? AND ${visible.sql}`).iterate(since,since,...visible.params);
 for(const r of rows as Iterable<any>){
  let o:any={};try{o=JSON.parse(r.origin||'{}');}catch{}
  const n=acc();n.tasks=1;
  if(r.usage){try{const u=JSON.parse(r.usage),t=u.total||{};const cw=cacheWriteOf(t),cr=cacheReadOf(t),fresh=(t.input_tokens||0)+cw;n.fresh+=fresh;n.cacheRead+=cr;n.output+=t.output_tokens||0;n.tokens+=fresh+cr+(t.output_tokens||0);n.usd+=realAnthropicCostUsd(r.executor||'claude-code',Number(u.costUsd)||0,u.model);}catch{}}
  const m=metered.get(r.id);if(m){n.tokens+=m.tokens;n.fresh+=m.fresh;n.cacheRead+=m.cacheRead;n.output+=m.output;addBilled(n.billed,m.billed);}
  if(!n.tokens)continue;
  const exec=r.executor||'claude-code';add(byExecutor[exec]??=acc(),n);if(executors?.length&&!executors.includes(exec))continue;
  const scene=sceneOf({mode:r.mode,prompt:r.prompt,origin:o});
  add(scenes[scene]??=acc(),n);add(bySpace[r.space_id]??=acc(),n);
  const chat = o.cli ? t('CLI · {user}', '命令行 · {user}', {user: o.cliName || o.cliUser || t('Member','成员')})
   : o.platform === 'dashboard' ? labels.dashboard : scene === 'distill' ? labels.distill
   : o.chatId ? chats.get(o.chatId) || (o.isPrivate ? t('Direct message','私聊') : o.chatId) : t('Other','其他');
  const c=byChat[chat]??={...acc(),scene:{}};add(c,n);c.scene[scene]=(c.scene[scene]||0)+n.tokens;
  const day=localTime(r.updated,10);(byDay[day]??={})[scene]=((byDay[day]??={})[scene]||0)+n.tokens;
  top.push({id:r.id,title:String(r.title||'').replace(/<at[^>]*>([^<]*)<\/at>/g,'@$1').replace(/\s+/g,' ').slice(0,80),scene,space:r.space_id,chat,executor:r.executor,tokens:n.tokens,fresh:n.fresh+n.output,output:n.output,usd:cents(n.usd),billed:roundBilled(n.billed),created:r.created});
 }
 const list=(m:Record<string,Acc>,label:(k:string)=>string=k=>k)=>Object.entries(m).map(([k,v])=>({key:k,label:label(k),...v,cacheHitRate:cacheHitRate(v.fresh,0,v.cacheRead),usd:cents(v.usd),billed:roundBilled(v.billed),avg:Math.round(v.tokens/Math.max(1,v.tasks))})).sort((a,b)=>b.tokens-a.tokens);
 const total=acc();for(const v of Object.values(scenes))add(total,v);
 const result = {
  // Each executor's display name, from the registry (the dashboard has no list of its own).
  harnessLabels:{...Object.fromEntries(allHarnesses().map(h=>[h.id,h.label])),direct:t('Direct','直连')},
  days,since,executors:executors?.length?executors:null,total:{...total,cacheHitRate:cacheHitRate(total.fresh,0,total.cacheRead),usd:cents(total.usd),billed:roundBilled(total.billed)},
  scenes:list(scenes,k=>labels[k]||k),bySpace:list(bySpace),byExecutor:list(byExecutor),
  byChat:list(byChat).slice(0,12).map(c=>({...c,mainScene:labels[Object.entries((byChat[c.key] as any).scene).sort((a:any,b:any)=>b[1]-a[1])[0]?.[0] as string]||''})),
  byDay:Object.entries(byDay).sort(([a],[b])=>a<b?-1:1).map(([day,v])=>({day,...v})),
  top:top.sort((a,b)=>b.tokens-a.tokens).slice(0,15).map(t=>({...t,sceneLabel:labels[t.scene]||t.scene})),
  labels,
 };
 if (usageCache.size >= 64) {
  for (const [k,v] of usageCache) if (v.expires <= Date.now()) usageCache.delete(k);
  if (usageCache.size >= 64) usageCache.delete(usageCache.keys().next().value!);
 }
 usageCache.set(cacheKey,{expires:Date.now()+USAGE_CACHE_TTL_MS,value:result});
 return result;
}
