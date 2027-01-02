import {useCallback,useSyncExternalStore} from 'react';
import {type Catalog, type Locale, type LocalePack, type Params, LOCALES, isLocale, matchLocale, packText, translate, translator} from '../core/i18n/shared.ts';
export {LOCALES, isLocale, translate};
export type {Locale, LocalePack, Params, Catalog};

const fallback: Locale = /* default-locale */ 'en';
const key = 'herald_language';
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
function savedLocale() {
 if (typeof window === 'undefined') return null;
 try { const saved = localStorage.getItem(key); return isLocale(saved) ? saved : null; }
 catch { return null; }
}
function browserLocale() {
 if (typeof window === 'undefined') return;
 for (const lang of navigator.languages || [navigator.language]) {
  const locale = matchLocale(lang);
  if (locale) return locale;
 }
}
export type LanguageState = {
 locale:Locale;
 defaultLocale:Locale;
 preference:Locale|null;
 replyLocale:Locale|null;
 userId?:string;
};
let current: LanguageState = {locale:savedLocale() || browserLocale() || fallback,defaultLocale:fallback,preference:savedLocale(),replyLocale:null};
export const getLocale = () => current.locale;
export const getLanguage = () => current;
export const useLocale = () => useSyncExternalStore(subscribe,getLocale,getLocale);
export const useLanguage = () => useSyncExternalStore(subscribe,getLanguage,getLanguage);
export const createTranslator = <const T extends Catalog>(catalog:T) => translator(catalog,getLocale);
export const t = (en:string,zh:string,params?:Params) => translate(getLocale(),en,zh,params);
export function setLanguage(state: LanguageState) {
 current = state;
 if (typeof document !== 'undefined') document.documentElement.lang = state.locale;
 for (const f of listeners) f();
}
export function initializeLanguage(auth:{actor?: {userId:string}|null; locale?:Locale; defaultLocale?:Locale; preference?:Locale|null; replyLocale?:Locale|null}) {
 const defaultLocale = auth.defaultLocale || fallback;
 const userId = auth.actor?.userId;
 const preference = userId ? auth.preference || null : savedLocale();
 setLanguage({locale:preference || browserLocale() || defaultLocale,defaultLocale,preference,replyLocale:auth.replyLocale || null,userId});
}
export function selectLanguage(preference:Locale|null, replyLocale:Locale|null=current.replyLocale) {
 if (!current.userId && typeof window !== 'undefined') {
  try { if (preference) localStorage.setItem(key,preference); else localStorage.removeItem(key); } catch {}
 }
 setLanguage({...current,preference,replyLocale,locale:preference || browserLocale() || current.defaultLocale});
}

let findPack: (name:string)=>LocalePack|undefined = () => undefined;
export function setExtensionLocaleLookup(fn:typeof findPack) { findPack = fn; }
export const extensionText = (name:string,key:string,params?:Params) => packText(findPack(name),getLocale(),key,params);
export function useExtensionText(name:string) {
 const locale = useLocale();
 return useCallback((key:string,params?:Params) => packText(findPack(name),locale,key,params),[name,locale]);
}
