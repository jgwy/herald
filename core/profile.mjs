// Everything that makes a deployment personal: whose agent this is, the time zone it speaks in, its public address,
// optional integrations. Nothing here is secret (credentials live encrypted in the database).
// The control service reads config/profile.json (or $HERALD_CONFIG); processes it starts (task containers, the Claude
// driver, the MCP server) get the same profile through $HERALD_PROFILE, so they never need the file.
import {readFileSync, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

/** The zone the host runs in (TZ or the system's), e.g. Europe/Berlin; UTC when it can't be read. */
const HOST_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const defaults = {
 agent: {name: 'Herald'},
 owner: {name: /* default-owner */ 'Owner', nickname: '', aliases: []},
 // The host's zone, labelled by its id, until the profile names one (deploy/profile.example.json shows a full setup).
 timezone: {id: HOST_ZONE, label: HOST_ZONE},
 defaultLocale: /* default-locale */ 'en',
 language: /* default-language */ 'English',
 publicUrl: 'http://127.0.0.1:18760',
 github: {account: '', orgs: []},
 gitlab: {host: '', label: 'GitLab', scene: '', note: ''},
 network: {intranetHosts: [], intranetProxy: '', companyHosts: [], vpnName: '', vpnContainer: '', intranetCheckMinutes: 15, intranetRepair: [], ownerWrite: false},
 scenes: [],
 privacy: {serverAddresses: [], platformNames: [], secretTerms: []},
 // Optional inputs for read-only health diagnostics.
 ops: {restartLog: '', diskPaths: []},
};

const merge = (a, b) => {
 if (!b || typeof b !== 'object' || Array.isArray(b)) return b ?? a;
 const out = {...a};
 for (const [k, v] of Object.entries(b)) out[k] = a && typeof a[k] === 'object' && !Array.isArray(a[k]) ? merge(a[k], v) : v;
 return out;
};

const appProfile = fileURLToPath(new URL('../config/profile.json', import.meta.url));
const dataRoot = process.env.HERALD_DATA || process.env.HERALD_DATA || '';
const dataProfile = dataRoot ? join(dataRoot, 'config', 'profile.json') : '';
const file = process.env.HERALD_CONFIG
 || (existsSync(appProfile) ? appProfile : (dataProfile && existsSync(dataProfile) ? dataProfile : appProfile));
/** The deployment's config folder (profile.json, persona.md, library/); only the control service reads files there. */
export const configDir = dirname(file);
function load() {
 if (process.env.HERALD_PROFILE) return JSON.parse(process.env.HERALD_PROFILE);
 return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

const configured = load();
export const profile = merge(defaults, configured);
export const ownerNameConfigured = !!configured.owner?.name;
export const AGENT = profile.agent.name, OWNER = profile.owner.name, TZ = profile.timezone.id, TZ_LABEL = profile.timezone.label;
/** The owner as prompts introduce him: "name（nickname）" when a different nickname is set. */
export const OWNER_FULL = OWNER + (profile.owner.nickname && profile.owner.nickname !== OWNER ? `（${profile.owner.nickname}）` : '');
/** Where the time zone's label says the owner is ("柏林时间" → "柏林"), for "the owner and the server are in …". */
export const TZ_PLACE = TZ_LABEL.replace(/时间$/, '');
/** A configured scene (profile.scenes: [{id, name, platform, position, short?, larkFrom?}]), or undefined. */
export const sceneOf = (id) => (profile.scenes || []).find(s => s && s.id === id);
/** How prompts call a scene's company: its short name, else its scene name, else the id. */
export const sceneLabel = (id) => { const s = sceneOf(id); return s?.short || s?.name || id; };
/** Environment entry that hands the profile to a child process or container: only what the runners, the MCP server and
 * the driver read. Server-only parts (scenes, privacy terms, company markers, network, model hosts, token files) stay in
 * the control service; a task container's environment is readable by whoever talks to that task. */
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
export const childProfile = () => ({...pick(profile, ['agent', 'timezone', 'language', 'defaultLocale', 'replyLocale']), owner: pick(profile.owner, ['name', 'nickname', 'aliases']),
 github: pick(profile.github, ['account', 'orgs']), gitlab: pick(profile.gitlab, ['host', 'label', 'note'])});
const LANGUAGE_NAME = {en: 'English', 'zh-CN': '简体中文', 'zh-HK': '繁體中文（香港）', 'zh-TW': '正體中文（台灣）'};
export const profileEnv = (locale = profile.defaultLocale, replyLocale = undefined, scoped = false) => ({
 HERALD_PROFILE: JSON.stringify({...(scoped ? {agent:{name:AGENT},timezone:{id:TZ},language:LANGUAGE_NAME[locale]||'简体中文'} : childProfile()), defaultLocale:locale, replyLocale}),
});

/** Offset of the configured zone from UTC at a given moment, in minutes. */
const zoneFormatter = new Intl.DateTimeFormat('en-US', {timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});
const currencyFormats = new Map();
export function tzOffset(at = new Date()) {
 const parts = Object.fromEntries(zoneFormatter
  .formatToParts(at).map(p => [p.type, p.value]));
 return Math.round((Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - at.getTime()) / 60e3);
}
/** An amount in a currency (ISO code), e.g. formatMoney(3.5, 'CNY') → "¥3.50". */
export function formatMoney(amount, currency, locale = profile.defaultLocale) {
 const n = Number(amount) || 0, code = String(currency || 'USD').trim().toUpperCase();
 // A malformed code (free text in a connection form) must not break the caller: "<amount> <code>" instead.
 try {
  const key = locale + ':' + code;
  let formatter = currencyFormats.get(key);
  if (!formatter) {
   formatter = new Intl.NumberFormat(locale,{style:'currency',currency:code});
   if (currencyFormats.size >= 48) currencyFormats.delete(currencyFormats.keys().next().value);
   currencyFormats.set(key,formatter);
  }
  return formatter.format(n);
 } catch { return `${n.toFixed(2)} ${code}`; }
}
/** "2026-11-09 08:30" (length 16) in the configured zone; pass 10 for the date, 19 for seconds. */
export const localTime = (at = new Date(), len = 16) => new Date(at).toLocaleString('sv-SE', {timeZone: TZ}).slice(0, len);
/** ISO string with the zone's offset, e.g. 2026-11-09T08:30:00+08:00. */
export function localIso(at = new Date()) {
 const d = new Date(at), off = tzOffset(d), sign = off < 0 ? '-' : '+', abs = Math.abs(off);
 return new Date(d.getTime() + off * 60e3).toISOString().slice(0, 19) + `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
/** "UTC+8" style label for prompts. */
export const utcLabel = () => { const o = tzOffset(); return `UTC${o < 0 ? '-' : '+'}${Math.abs(o) / 60}`; };
/** The prefix of command-line keys (profile cli.keyPrefix): new keys start with it; the leak checks and log redaction
 *  look for it. Existing keys keep working whatever prefix they were issued with (they are looked up by hash). */
export const CLI_KEY_PREFIX = String(profile.cli?.keyPrefix || 'hrd_');
export const CLI_KEY_RE = CLI_KEY_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Operating mode: 'personal' (single owner) or 'team' (multi-user RBAC & workspace portal). */
export const MODE = (process.env.HERALD_MODE || profile.mode || 'personal') === 'team' ? 'team' : 'personal';
export const IS_TEAM = MODE === 'team';
/** Labels for the public sign-in page and extension UIs. */
export const ORG = String(profile.orgName || AGENT);
export const TAGLINE = String(profile.tagline || (profile.defaultLocale === 'en'
 ? (IS_TEAM ? `${ORG} team workspace` : OWNER ? `Personal agent for ${OWNER}` : 'Personal agent')
 : profile.defaultLocale === 'zh-HK'
  ? (IS_TEAM ? `${ORG} 團隊工作台` : `${OWNER ? OWNER + '的' : ''}個人智能體`)
  : profile.defaultLocale === 'zh-TW'
   ? (IS_TEAM ? `${ORG} 團隊工作台` : `${OWNER ? OWNER + '的' : ''}個人智慧體`)
   : (IS_TEAM ? `${ORG} 团队工作台` : `${OWNER ? OWNER + '的' : ''}个人智能体`)));
export const resolvedAgentName = () => AGENT;
/** Explicit admin identifiers from profile.admins (emails, usernames, or external IDs). */
export const ADMINS = Array.isArray(profile.admins) ? profile.admins.map(String) : [];
/** Primary dashboard HTTP port. */
export const HERALD_PORT = Number(process.env.HERALD_PORT || process.env.HERALD_PORT || profile.port || 18760);
if (!Number.isInteger(HERALD_PORT) || HERALD_PORT < 0 || HERALD_PORT > 65535) throw new Error('Invalid dashboard port');
if (!configured.publicUrl) profile.publicUrl = `http://127.0.0.1:${HERALD_PORT}`;
/** Optional external config/policy directory (e.g. mounted read-only in enterprise deployments). */
export const HERALD_ETC_DIR = process.env.HERALD_ETC_DIR || '';
