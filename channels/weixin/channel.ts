// WeChat (Tencent iLink bot): private chats only, plain text, no reactions (greetings get a canned reply), "typing",
// only the owner (who scanned the QR code) and people he allowed may use it. QR login: routes.ts.
import {readFileIn, defineChannel} from '../../core/sdk.ts';
import {z} from 'zod';
import {preloadWeixin} from './attachments.ts';
import {notes} from './notes.mjs';
import {weixinConnect, weixinDeliver, weixinAdmit, weixinTyping, greeting} from './weixin.ts';
import {weixinRoutes} from './routes.ts';

async function sendWeixin(c:any,origin:any,body:string,files:{path:string,name:string}[],roots:string[]){
 const ready:{name:string,data:Buffer}[]=[],failed:string[]=[];
 for(const f of files){try{ready.push({name:f.name,data:readFileIn(roots,f.path,30*1024*1024)});}catch(e:any){failed.push(`${f.name}（${String(e?.message||e).slice(0,120)}）`);}}
 return weixinDeliver(c,origin,failed.length?`${body}\n\n附件未能发送：${failed.join('、')}`:body,ready);
}

export default defineChannel({
 id: 'weixin',
 label: '微信',
 appName: '微信',
 description: '微信智能体接口（腾讯 iLink）：私聊。是飞书公司的另一个入口，任务用那家公司的工具和资料。',
 scenes: {alsoOn: ['feishu']},
 start: (space, c, ctx) => c.token ? weixinConnect(space, c, ctx.status, ctx.receive) : undefined,
 deliver: (c, origin, o, files, roots) => sendWeixin(c, origin, o.body, files, roots),
 greet: greeting,
 // The token comes from the QR login; the dashboard changes only on/off and who besides the owner may talk to the bot.
 config: {secrets: ['token'], save: (old, body) => {
  const p = z.object({enabled: z.boolean().optional(), allowFrom: z.array(z.string().trim().min(3).max(200)).max(50).optional()}).strict().parse(body);
  if (!old.token) throw Object.assign(new Error('请先扫码登录微信'), {statusCode: 409});
  return {...old, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined))};
 }},
 card: (c, message) => ({configured: !!c?.token, unconfigured: '未登录：扫码连接微信', problem: message && /失效|失败/.test(message) ? message : '', idle: '已登录'}),
 admit: weixinAdmit,
 typing: weixinTyping,
 notes,
 preload: (t, origin, home) => preloadWeixin(origin, home),
 routes: weixinRoutes,
});
