import {AsyncLocalStorage} from 'node:async_hooks';
import {profile} from '../profile.mjs';
import {type Catalog, type Locale, type LocalePack, type Params, isLocale, translate, translator} from './shared.ts';

export type {Locale, LocalePack, Params, Catalog};
export {translate};
export const defaultLocale: Locale = isLocale(profile.defaultLocale) ? profile.defaultLocale : /* default-locale */ 'en';
const context = new AsyncLocalStorage<Locale>();
export function getLocale(): Locale { return context.getStore() || defaultLocale; }
export function withLocale<R>(locale: Locale, fn:()=>R): R { return context.run(locale,fn); }
export const t = (en:string,zh:string,params?:Params) => translate(getLocale(),en,zh,params);
export const createTranslator = <const T extends Catalog>(catalog:T) => translator(catalog,getLocale);
