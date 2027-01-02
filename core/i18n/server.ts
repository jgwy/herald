import {profile} from '../profile.mjs';
import {db} from '../db/connection.ts';
import {taskOrigin} from '../access/authority.ts';
import {type Locale, type LocalePack, type Params, isLocale, packText} from './shared.ts';
import {defaultLocale, getLocale} from './context.ts';
export * from './context.ts';

function preference(value:unknown) {return isLocale(value) ? value : null;}
// Reuse prepared statements only. Preference changes remain visible immediately.
let account: ReturnType<typeof db.prepare> | undefined;
let workspace: ReturnType<typeof db.prepare> | undefined;
export function userLanguages(id:string) {
 account ??= db.prepare(`SELECT json_extract(meta,'$.language.locale') locale,
  json_extract(meta,'$.language.replyLocale') replyLocale FROM users WHERE id=? AND json_valid(meta)`);
 const row=account.get(id);
 return {preference:preference(row?.locale), replyLocale:preference(row?.replyLocale)};
}
export function localeForUser(userId:string, fallback:Locale=defaultLocale):Locale {
 return userId ? userLanguages(userId).preference || fallback : fallback;
}
export function spacePreference(spaceId:string) {
 if (!spaceId) return null;
 workspace ??= db.prepare("SELECT json_extract(value,'$') locale FROM settings WHERE key=? AND json_valid(value)");
 return preference(workspace.get('language:'+spaceId)?.locale) || preference(profile.team?.spaces?.[spaceId]?.locale);
}
export function localeForSpace(spaceId:string):Locale {
 return (spaceId && spacePreference(spaceId)) || defaultLocale;
}
function recipient(o:any):string | undefined {
 if (o?.ownerDM || o?.privateOnly) return 'owner';
 if ((o?.chatId && !o.isPrivate) || o?.sharedThread) return;
 if (o?.isOwner || o?.cliUser === 'owner') return 'owner';
 return o?.teamUserId || o?.userId;
}
export function localeForOrigin(origin:any,spaceId?:string):Locale {
 if (origin?.cli && isLocale(origin.locale)) return origin.locale;
 const user=recipient(origin);
 const privateLocale = user && userLanguages(user).preference;
 return privateLocale || (!origin?.sharedThread && !origin?.chatId && preference(origin?.locale))
  || localeForSpace(origin?.configSpace || spaceId || '');
}
export function localeForTask(task:any):Locale { return localeForOrigin(taskOrigin(task),task.space_id); }
export function taskLanguages(task:any) {
 const origin=taskOrigin(task);
 const user=recipient(origin);
 const account=user ? userLanguages(user) : null;
 const ui=(origin.cli && preference(origin.locale)) || account?.preference ||
  (!origin.sharedThread && !origin.chatId && preference(origin.locale));
 const reply=preference(origin.replyLocale) || account?.replyLocale;
 const space=ui && reply ? null : spacePreference(origin.configSpace || task.space_id);
 return {locale:ui || space || defaultLocale,replyLocale:reply || space || undefined};
}
export const replyLocaleForTask=(task:any)=>taskLanguages(task).replyLocale;
let findPack: (name:string)=>LocalePack|undefined = () => undefined;
export function setExtensionLocaleLookup(fn:typeof findPack) { findPack = fn; }
export const extensionText = (name:string,key:string,params?:Params) => packText(findPack(name),getLocale(),key,params);
