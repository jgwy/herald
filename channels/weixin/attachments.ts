// WeChat attachments: media on the message itself, fetched by its media key.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {writeFileIn} from '../../core/sdk.ts';
import {weixinDownload} from './weixin.ts';

export async function preloadWeixin(origin:any,home:string){
 const out:string[]=[];
 for(const [i,f] of (origin.attachments||[]).slice(0,6).entries()){
  const ext=f.name&&/\.[a-z0-9]{2,5}$/i.test(f.name)?f.name.slice(f.name.lastIndexOf('.')):f.kind==='image'?'.jpg':f.kind==='video'?'.mp4':'';
  const name=`wx-${String(origin.messageId).slice(-8)}-${i}${ext}`;
  if(!existsSync(join(home,'downloads',name)))try{writeFileIn(home,'downloads/'+name,await weixinDownload(f));}catch{continue;}
  out.push('/session/downloads/'+name);}
 return out;
}
