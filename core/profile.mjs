// Everything that makes a deployment personal: whose agent this is, the time zone it speaks in, its public address,
// optional integrations. Nothing here is secret (credentials live encrypted in the database).
// The control service reads config/profile.json (or $HERALD_CONFIG); processes it starts (task containers, the Claude
// driver, the MCP server) get the same profile through $HERALD_PROFILE, so they never need the file.
import {readFileSync, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname} from 'node:path';

/** The zone the host runs in (TZ or the system's), e.g. Europe/Berlin; UTC when it can't be read. */
const HOST_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const defaults = {
 agent: {name: 'Herald'},
 owner: {name: '主人', nickname: '', aliases: []},
 // The host's zone, labelled by its id, until the profile names one (config/profile.example.json shows a full setup).
 timezone: {id: HOST_ZONE, label: HOST_ZONE},
 language: 'English',
 publicUrl: 'http://127.0.0.1:18760',
 github: {account: '', orgs: []},
 gitlab: {host: '', label: 'GitLab', scene: '', note: ''},
 network: {intranetHosts: [], intranetProxy: '', companyHosts: [], vpnName: '', vpnContainer: '', intranetCheckMinutes: 15, intranetRepair: [], ownerWrite: false},
 scenes: [],
 privacy: {serverAddresses: [], platformNames: [], secretTerms: []},
 // How the service restarts itself and where its health check looks: restartCommand (default: the app's
 // deploy/restart-safe.sh), restartLog (tailed by herald_ops health; none by default), diskPaths (default: data root and /).
 ops: {restartCommand: '', restartLog: '', diskPaths: []},
};

const merge = (a, b) => {
 if (!b || typeof b !== 'object' || Array.isArray(b)) return b ?? a;
 const out = {...a};
 for (const [k, v] of Object.entries(b)) out[k] = a && typeof a[k] === 'object' && !Array.isArray(a[k]) ? merge(a[k], v) : v;
 return out;
};

const file = process.env.HERALD_CONFIG || fileURLToPath(new URL('../config/profile.json', import.meta.url));
/** The deployment's config folder (profile.json, persona.md, library/); only the control service reads files there. */
export const configDir = dirname(file);
function load() {
 if (process.env.HERALD_PROFILE) return JSON.parse(process.env.HERALD_PROFILE);
 return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

export const profile = merge(defaults, load());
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
export const childProfile = () => ({...pick(profile, ['agent', 'timezone', 'language']), owner: pick(profile.owner, ['name', 'nickname', 'aliases']),
 github: pick(profile.github, ['account', 'orgs']), gitlab: pick(profile.gitlab, ['host', 'label', 'note'])});
export const profileEnv = () => ({HERALD_PROFILE: JSON.stringify(childProfile())});

/** Offset of the configured zone from UTC at a given moment, in minutes. */
export function tzOffset(at = new Date()) {
 const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'})
  .formatToParts(at).map(p => [p.type, p.value]));
 return Math.round((Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - at.getTime()) / 60e3);
}
/** An amount in a currency (ISO code), e.g. formatMoney(3.5, 'CNY') → "¥3.50". */
export function formatMoney(amount, currency) {
 const n = Number(amount) || 0, code = String(currency || 'USD').trim().toUpperCase();
 // A malformed code (free text in a connection form) must not break the caller: "<amount> <code>" instead.
 try { return new Intl.NumberFormat('zh-CN', {style: 'currency', currency: code}).format(n); } catch { return `${n.toFixed(2)} ${code}`; }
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
