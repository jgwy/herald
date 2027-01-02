// Resolve a private route from live credentials. The stored workspace takes
// precedence over routing hints on a task or an outbound message.
import {isSupervisor} from '../access/who.ts';
import {botChannels, channelOf} from '../channel.ts';
import {credential, getSetting} from '../db/settings.ts';

type Bot = {space: string; kind: string; config: any};

export function ownerDestination(configSpace:string,platform:string,c:any){
 if(isSupervisor(configSpace,platform,c.appId)&&c.privateChatId){
  return {platform,configSpace,appId:c.appId,senderId:c.ownerId,chatId:c.privateChatId,isPrivate:true,privateOnly:true};
 }
 return {platform,configSpace,appId:c.appId,senderId:c.ownerId,chatId:null,openId:c.ownerId,isPrivate:true,ownerDM:true};
}

export function ownerConfig(origin?: {configSpace?:string; platform?:string}, taskSpace?:string|null): Bot|null {
 const space=taskSpace||origin?.configSpace;
 const primary=getSetting('supervisor');
 if(space&&space!=='private'&&space!=='guest'&&space!=='shared'){
  const all=botChannels();
  const preferred=origin?.platform;
  const kinds=preferred&&all.includes(preferred)?[preferred,...all.filter(k=>k!==preferred)]:all;
  for(const kind of kinds){
   const supervisor=primary?.spaceId===space&&primary.kind===kind;
   if(!supervisor&&!channelOf(kind)?.ownerDM)continue;
   const config=credential(space,kind);
   if(!config?.enabled||!config.ownerId||!config.appId)continue;
   if(supervisor&&(config.appId!==primary.appId||!config.privateChatId))continue;
   return {space,kind,config};
  }
 }
 if(!primary?.spaceId||!primary.kind)return null;
 const config=credential(primary.spaceId,primary.kind);
 if(!config?.enabled||!config.ownerId||!config.appId||!config.privateChatId)return null;
 if(primary.appId!==config.appId)return null;
 return {space:primary.spaceId,kind:primary.kind,config};
}

export function spaceOwnerDestination(space?:string|null,preferredPlatform?:string|null){
 const bot=ownerConfig({platform:preferredPlatform||undefined},space);
 return bot?ownerDestination(bot.space,bot.kind,bot.config):null;
}
