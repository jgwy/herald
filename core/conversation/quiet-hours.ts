// Evaluate at dispatch time as a queued or retried message can cross a boundary.
import {profile, tzOffset} from '../profile.mjs';

function minute(text:unknown) {
 if (typeof text!=='string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(text))
  throw Error('Expected HH:mm for groupQuietHours / 群聊免打扰时间需为 HH:mm');
 return Number(text.slice(0,2))*60+Number(text.slice(3));
}

export function quietSchedule(config?:{start:string; end:string}|false) {
 if (config === undefined || config === false) return () => null;
 const start=minute(config?.start), end=minute(config?.end);
 if (start===end) throw Error('Empty groupQuietHours interval / 群聊免打扰起止时间相同');
 return (at=Date.now()):string|null=>{
  const offset=tzOffset(new Date(at));
  const current=((Math.floor(at/60000)+offset)%1440+1440)%1440;
  if (start<end ? current<start || current>=end : current<start && current>=end) return null;
  const target=(Math.floor(at/60000)+(end-current+1440)%1440)*60000;
  // Re-evaluate at the next poll if the local clock skips or repeats an hour.
  const adjusted=target+(offset-tzOffset(new Date(target)))*60000;
  return new Date(adjusted>at ? adjusted : target).toISOString();
 };
}
const quietUntil=quietSchedule(profile.groupQuietHours);
export function groupQuietUntil(origin:{chatId?:string;isPrivate?:boolean;ownerDM?:boolean},at=Date.now()) {
 return origin.chatId && !origin.isPrivate && !origin.ownerDM ? quietUntil(at) : null;
}
