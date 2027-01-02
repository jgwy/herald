// Shared by browser and server. Keep this dependency-free and safe for worker bundles.
import {toChineseVariant} from './zh-convert.ts';

export const LOCALES = ['en','zh-CN','zh-HK','zh-TW'] as const;
export type Locale = typeof LOCALES[number];
export type Params = Readonly<Record<string,unknown>>;
export type Catalog = Readonly<Record<string,readonly [string,string]>>;
export type LocalePack = {
 en: Readonly<Record<string,string>>;
 'zh-CN'?: Readonly<Record<string,string>>;
 'zh-HK'?: Readonly<Record<string,string>>;
 'zh-TW'?: Readonly<Record<string,string>>;
};
export const isLocale = (value: unknown): value is Locale =>
 value === 'en' || value === 'zh-CN' || value === 'zh-HK' || value === 'zh-TW';
export function matchLocale(value: unknown): Locale | undefined {
 if (typeof value !== 'string') return;
 const normalized = value.trim().toLowerCase().replace(/\..*$/, '');
 if (!normalized) return;
 const parts = normalized.split(/[-_]/);
 if (parts[0] === 'en') return 'en';
 if (parts[0] === 'zh') {
  const sub = parts.slice(1);
  if (sub.includes('hans')) return 'zh-CN';
  if (sub.includes('hk') || sub.includes('mo')) return 'zh-HK';
  if (sub.includes('tw') || sub.includes('hant')) return 'zh-TW';
  return 'zh-CN';
 }
}

export function localizeChinese(text: string, locale: Locale): string {
 return locale === 'zh-HK' || locale === 'zh-TW' ? toChineseVariant(text, locale) : text;
}

export function negotiateLocale(header: string | undefined, fallback: Locale): Locale {
 if (!header || header.length > 4096) return fallback;
 let best = fallback, max = 0;
 for (const part of header.split(',')) {
  const [range, weight] = part.trim().split(/\s*;\s*/);
  const locale = matchLocale(range);
  if (!locale) continue;
  const quality = weight == null ? 1 : /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i.test(weight) ? Number(weight.slice(2)) : 0;
  if (quality > max) { max = quality; best = locale; }
  if (max === 1) break;
 }
 return best;
}

export function interpolate(template: string, params?: Params): string {
 if (!params || !template.includes('{')) return template;
 return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole,key) =>
  Object.hasOwn(params,key) ? String(params[key] ?? '') : whole);
}

export function translate(locale: Locale, en: string, zh: string, params?: Params) {
 const template = locale === 'en' ? en : localizeChinese(zh, locale);
 return interpolate(template, params);
}

export function translator<const T extends Catalog>(catalog: T, current: () => Locale) {
 return (key: keyof T & string, params?: Params, locale = current()) => {
  const pair = Object.hasOwn(catalog,key) && catalog[key];
  return pair ? translate(locale,pair[0],pair[1],params) : key;
 };
}

// Validate extension catalogs once at registration, away from the render path.
export function validateLocalePack(pack: LocalePack) {
 const keys = (text:string) => [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m=>m[1]))].sort().join(',');
 if (!pack?.en || typeof pack.en !== 'object' || Array.isArray(pack.en)) throw new TypeError('Missing en catalog');
 for (const locale of LOCALES) {
  const dict = pack[locale];
  if (dict === undefined) continue;
  if (!dict || typeof dict !== 'object' || Array.isArray(dict)) throw new TypeError('Invalid catalog: '+locale);
  for (const [key, text] of Object.entries(dict)) {
   if (!Object.hasOwn(pack.en,key) || typeof text !== 'string' || !text.trim() ||
     (locale !== 'en' && keys(text) !== keys(pack.en[key]))) {
    throw new TypeError('Invalid message or placeholders: '+locale+'.'+key);
   }
  }
 }
}

export function packText(pack: LocalePack | undefined, locale: Locale, key: string, params?: Params) {
 if (!pack || !pack.en || !Object.hasOwn(pack.en,key)) return key;
 const dict = pack[locale];
 const direct = dict && Object.hasOwn(dict,key) && dict[key];
 let source: string | undefined;
 if (typeof direct === 'string' && direct) {
  source = direct;
 } else if (locale === 'zh-HK' || locale === 'zh-TW') {
  const zhDict = pack['zh-CN'];
  const zhText = zhDict && Object.hasOwn(zhDict,key) && zhDict[key];
  if (typeof zhText === 'string' && zhText) source = toChineseVariant(zhText, locale);
 }
 if (!source) source = pack.en[key];
 return typeof source === 'string' ? interpolate(source,params) : key;
}
