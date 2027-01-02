// Unified MCP server registry: managed DB entries (metadata in settings.mcpServers, encrypted env/headers in
// credentials 'mcp:<name>'), local config/mcp.json entries, and extension mcpServers(task) hooks.
// Precedence: managed > config/mcp.json > extension. Reserved name: 'herald'.
// Supports ${secret:name} and ${secret:name.field} runtime interpolation from the encrypted credential store.
import {existsSync, readFileSync} from 'node:fs';
import {allHarnesses} from '../harness-registry.ts';
import {join} from 'node:path';
import {configDir} from '../profile.mjs';
import {credential, db, event, getSetting, now, saveCredential, setSetting} from '../store.ts';
import {activeCliTier, taskAudience, isHookId, validHookOrigin} from '../access/who.ts';
import {requestSource} from '../access/authority.ts';
import type {ExtensionMcpServer} from '../extension-types.ts';
import {extensionMcpServers} from '../extensions.ts';
import {secret} from '../broker/secrets.ts';

export type McpTransport = 'stdio' | 'http' | 'sse';
export type McpAudience = 'owner' | 'member' | 'guest';
type McpSource = NonNullable<ExtensionMcpServer['sources']>[number];
export type McpServer = {
 name: string;
 transport?: McpTransport;
 secretKeys?: string[];
 command?: string;
 args?: string[];
 env?: Record<string, string>;
 url?: string;
 headers?: Record<string, string>;
};
export type ManagedMcpMeta = {
 name: string;
 label?: string;
 description?: string;
 transport: McpTransport;
 enabled: boolean;
 command?: string;
 args?: string[];
 url?: string;
 audience: McpAudience[];
 sources?: McpSource[];
 spaces: string[];
 envKeys: string[];
 headerKeys: string[];
 created: string;
 updated: string;
};
export type McpView = {
 name: string;
 label?: string;
 description?: string;
 transport: McpTransport;
 enabled: boolean;
 command?: string;
 args?: string[];
 url?: string;
 audience: McpAudience[];
 sources?: McpSource[];
 spaces: string[];
 envKeys: string[];
 headerKeys: string[];
 source: 'managed' | 'file' | 'extension';
 editable: boolean;
 extension?: string;
 updated?: string;
 proxyDeclared?: boolean;
 shadows?: 'file' | 'extension';
};

const SETTING_KEY = 'mcpServers';
const CRED_PREFIX = 'mcp:';
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_AUDIENCES = new Set<McpAudience>(['owner', 'member', 'guest']);
const STANDARD_SOURCES = new Set<McpSource>(['chat', 'web', 'dashboard', 'cli', 'system']);
const MAX_SERVERS = 60;
const MAX_VAL_CHARS = 8192;
const SECRET_REF_RE = /\$\{secret:([a-z][a-z0-9-]{1,40})(?:\.([a-zA-Z][a-zA-Z0-9_]{0,40}))?\}/g;
const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', '169.254.170.2', 'fd00:ec2::254', '[fd00:ec2::254]', 'metadata.google.internal', 'metadata.goog']);

const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), {statusCode});
const bare = <T>(o: any): Record<string, T> => Object.assign(Object.create(null), o && typeof o === 'object' ? o : {});

function checkName(raw: any): string {
 const name = String(raw || '').trim().toLowerCase();
 if (!NAME_RE.test(name)) throw fail('MCP 名称只能是小写字母、数字、下划线或连字符，以字母或数字开头（1–32 位）');
 if (name === 'herald') throw fail('名称 "herald" 为系统保留名，不能覆盖');
 return name;
}

// Validate before deduplication. A bad allowlist must never broaden access, fall
// back to defaults, or unmask a lower-priority definition of the same server.
function validSource(value: unknown, members: McpAudience[]) {
 if (typeof value !== 'string' || value.length > 166) return false;
 if (STANDARD_SOURCES.has(value as McpSource)) return true;
 const [kind, hook, connection, extra] = value.split(':',4);
 return kind === 'hook' && members.includes('member') && isHookId(hook) &&
  (connection === undefined || isHookId(connection)) && extra === undefined;
}
type Scope = Pick<ManagedMcpMeta, 'audience' | 'spaces' | 'sources'>;
function normalizeScope({audience = ['owner'], spaces = [], sources}: {
 audience?: unknown; spaces?: unknown; sources?: unknown;
}, strict = false): Scope & {enabled?: false} {
 const validAudience = Array.isArray(audience) && audience.length > 0 &&
  audience.every(a => typeof a === 'string' && VALID_AUDIENCES.has(a.trim().toLowerCase() as McpAudience));
 const validSpaces = Array.isArray(spaces) && spaces.every(s => typeof s === 'string' && s.trim());
 const members = validAudience ? audience.map(a=>a.trim().toLowerCase() as McpAudience) : [];
 const validSources = sources === undefined || (Array.isArray(sources) && sources.length > 0 && sources.length <= 100 &&
  sources.every(s => validSource(s, members)));
 if (!validAudience || !validSpaces || !validSources) {
  if (!strict) return {enabled:false, audience:[], spaces:[], sources:[]};
  if (!validAudience || !validSpaces) throw fail('MCP 受众和空间须为有效标识数组，请至少选择一个受众');
  throw fail('MCP 请求来源无效，Webhook 须指定连接并允许成员受众');
 }
 return {
  audience: [...new Set(members)],
  spaces: [...new Set(spaces.map(s => s.trim()))],
  ...(sources && {sources: [...new Set<McpSource>(sources)]}),
 };
}

function normalizePairs(raw: any, keyRe: RegExp, label: string): Record<string, string> {
 const out = bare<string>({});
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
 for (const [k, v] of Object.entries(raw)) {
  const key = String(k || '').trim();
  if (!keyRe.test(key)) throw fail(`${label} 键名不合法：${key}`);
  const val = String(v ?? '');
  if (val.length > MAX_VAL_CHARS) throw fail(`${label} 值过长：${key}（上限 ${MAX_VAL_CHARS} 字符）`);
  out[key] = val;
 }
 return out;
}

function checkUrl(raw: any): string {
 const urlStr = String(raw || '').trim();
 let u: URL;
 try { u = new URL(urlStr); } catch { throw fail('无效的 MCP URL'); }
 if (u.protocol !== 'http:' && u.protocol !== 'https:') throw fail('MCP URL 仅支持 http:// 或 https://');
 if (u.username || u.password || /\$\{secret:/i.test(urlStr) || [...u.searchParams.keys()].some(k => /token|secret|password|key|signature|auth/i.test(k))) {
  throw fail('请使用加密请求头保存凭据，URL 中不能包含认证信息');
 }
 if (BLOCKED_METADATA_HOSTS.has(u.hostname.toLowerCase().replace(/\.$/, ''))) throw fail('不允许访问云元数据地址');
 return urlStr;
}

function hasReferences(map?: Record<string, string>) {
 return Object.values(map || {}).some(v => String(v).includes('${secret:'));
}

function interpolateSecrets(map?: Record<string, string>): Record<string, string> {
 const out = bare<string>({});
 for (const [k, v] of Object.entries(map || {})) {
  out[k] = String(v).replace(SECRET_REF_RE, (_m, name, field) => {
   const value = secret(name, field || 'value');
   if (!value) throw fail('凭据引用不可用，请检查凭据名、字段和已填值');
   return value;
  });
  if (out[k].includes('${secret:')) throw fail('凭据引用格式无效');
 }
 return out;
}

function readManagedMeta(): Record<string, ManagedMcpMeta> {
 return bare<ManagedMcpMeta>(getSetting(SETTING_KEY, {}));
}

function readManagedSecrets(name: string): {env: Record<string, string>; headers: Record<string, string>} {
 const raw = credential('private', CRED_PREFIX + name);
 return {
  env: raw?.env && typeof raw.env === 'object' ? raw.env : {},
  headers: raw?.headers && typeof raw.headers === 'object' ? raw.headers : {},
 };
}

function inferTransport(raw: any, url?: string): McpTransport {
 // A URL never denotes a local subprocess, even if a stale file declares stdio.
 if (!url) return 'stdio';
 const t = String(raw || '').trim().toLowerCase();
 if (t === 'http' || t === 'streamable-http' || t === 'streamable_http') return 'http';
 return t === 'sse' || /\/sse(?:[/?#]|$)/i.test(url) ? 'sse' : 'http';
}

type FileEntry = McpServer & Scope & {transport: McpTransport; enabled: boolean};
type Definition = {
 view: McpView;
 // Decrypt only after selection, scope and runner checks. Never cache the interpolated values.
 values: () => {headers?: Record<string, string>; env?: Record<string, string>};
};
let fileCache: {at: number; servers: FileEntry[]; endpoints: Set<string>} | null = null;
let managedCache: {at: number; meta: ManagedMcpMeta[]} | null = null;

export function invalidateMcpCache() {
 fileCache = null;
 managedCache = null;
}

function endpointOf(value: string) {
 const u = new URL(value);
 return (u.host + u.pathname).toLowerCase().replace(/\/+$/, '');
}

function loadFileServers() {
 if (fileCache && Date.now() - fileCache.at < 60000) return fileCache;
 const file = join(configDir, 'mcp.json');
 let raw: any = {};
 try {
  if (existsSync(file)) raw = JSON.parse(readFileSync(file, 'utf8'));
 } catch { console.error('[mcp.json] 配置读取失败'); }
 const source = raw?.servers || raw?.mcpServers || {};
 const endpoints = new Set<string>();
 const servers: FileEntry[] = [];
 for (const [name, s] of Object.entries<any>(source)) {
  if (!NAME_RE.test(name) || name === 'herald' || !s) continue;
  try {
   const url = s.url || s.serverUrl || s.httpUrl;
   if (!url && !s.command) continue;
   // Only servers.*.url is used to provision the read-only proxy by deploy/egress/run.sh.
   if (raw.servers && s.url) endpoints.add(endpointOf(s.url));
   servers.push({
    name,
    enabled: s.enabled !== false && !s.disabled,
    transport: url ? inferTransport(s.transport || s.type, url) : 'stdio',
    ...(url
     ? {url: checkUrl(url), headers: normalizePairs(s.headers, HEADER_KEY_RE, '请求头')}
     : {command: String(s.command), args: Array.isArray(s.args) ? s.args.map(String) : [], env: normalizePairs(s.env, ENV_KEY_RE, '环境变量')}),
    ...normalizeScope(s),
   });
  } catch { console.error('[mcp.json] 服务配置无效', name); }
 }
 if (process.env.MCP_ENDPOINTS !== undefined) {
  endpoints.clear();
  for (const value of process.env.MCP_ENDPOINTS.split(',')) endpoints.add(value.trim().toLowerCase().replace(/\/+$/, ''));
 }
 fileCache = {at: Date.now(), servers, endpoints};
 return fileCache;
}

function loadManagedServers() {
 if (!managedCache || Date.now() - managedCache.at >= 15000) {
  const meta = Object.values(readManagedMeta())
   .filter(m => m && NAME_RE.test(m.name) && m.name !== 'herald')
   .map(m => ({...m, ...normalizeScope(m)}))
   .sort((a, b) => a.name.localeCompare(b.name));
  managedCache = {at: Date.now(), meta};
 }
 return managedCache.meta;
}

const ownerView = {space_id: 'private', mode: 'work', origin: '{"isOwner":true}'};

/** Resolve names before applying enabled, audience, space and transport filters. */
function registry(task: any): Map<string, Definition> {
 const definitions = new Map<string, Definition>();
 for (const m of loadManagedServers()) {
  const {created: _created, ...meta} = m;
  definitions.set(m.name, {
   view: {...meta, transport: inferTransport(meta.transport, meta.url), source: 'managed', editable: true},
   values: () => readManagedSecrets(m.name),
  });
 }
 const add = (s: FileEntry, extension?: string) => {
  if (!NAME_RE.test(s.name) || s.name === 'herald' || !(s.command || s.url)) return;
  const existing = definitions.get(s.name);
  if (existing) {
   existing.view.shadows ??= extension ? 'extension' : 'file';
   return;
  }
  const view: McpView = {
   name: s.name, enabled: s.enabled, transport: s.transport, audience: s.audience, spaces: s.spaces,
   ...(s.url ? {url: s.url} : {command: s.command, args: s.args || []}),
   ...(s.sources && {sources: s.sources}),
   envKeys: Object.keys(s.env || {}), headerKeys: Object.keys(s.headers || {}),
   source: extension ? 'extension' : 'file', editable: false, extension,
  };
  definitions.set(s.name, {view, values: () => ({env: s.env, headers: s.headers})});
 };
 for (const s of loadFileServers().servers) add(s);
 for (const {ext, ...s} of extensionMcpServers(task)) {
  add({...s, enabled: true, transport: inferTransport(s.transport, s.url), ...normalizeScope(s)}, ext);
 }
 return definitions;
}

export function enabledMcpCount() {
 let count = 0;
 for (const {view} of registry(ownerView).values()) if (view.enabled) count++;
 return count;
}

function publicView(source: McpView): McpView {
 const view = {...source};
 if (view.url) {
  try {
   const original = checkUrl(view.url);
   view.proxyDeclared = loadFileServers().endpoints.has(endpointOf(original));
  } catch {
   delete view.url;
   view.enabled = false;
  }
 }
 return view;
}

export function listMcpServers() {
 const servers = [...registry(ownerView).values()].map(({view}) => publicView(view));
 const harnesses = allHarnesses().map(h => ({
  id: h.id, label: h.label, where: h.launch.where, transports: h.mcpTransports || [],
 }));
 return {servers, harnesses};
}

type SaveMode = 'create' | 'update' | 'upsert' | 'draft';

function prepareManaged(input: any, mode: SaveMode = 'draft') {
 const name = checkName(input?.name);
 const all = readManagedMeta();
 const old = all[name];
 if (mode === 'create') {
  if (old) throw fail(`MCP 服务 ${name} 已存在，请编辑原服务或使用其他标识`, 409);
  if (registry(ownerView).has(name)) throw fail(`标识 ${name} 已由文件或扩展使用，请更换服务标识`, 409);
 }
 if (mode === 'update' && !old) throw fail('服务已删除或由文件、扩展管理，请刷新后重试', 404);
 if (!old && Object.keys(all).length >= MAX_SERVERS) throw fail(`MCP 服务数量已达上限（${MAX_SERVERS}）`);

 const rawUrl = input?.url ?? input?.serverUrl ?? input?.httpUrl;
 const rawCmd = input?.command;
 const isRemote = rawUrl !== undefined ? Boolean(String(rawUrl || '').trim()) : rawCmd !== undefined ? !String(rawCmd || '').trim() : !!old?.url;
 const url = isRemote ? checkUrl(rawUrl ?? old?.url) : undefined;
 const command = !isRemote ? String(rawCmd ?? old?.command ?? '').trim() : undefined;
 if (!url && !command) throw fail('请填写远程 URL（http/sse）或本地命令 command（stdio）');
 if (command && (command.length > 512 || /[\r\n\0]/.test(command))) throw fail('command 格式不合法');

 const transport: McpTransport = url
  ? (inferTransport(input?.transport || input?.type || (url === old?.url ? old?.transport : undefined), url) === 'sse' ? 'sse' : 'http')
  : 'stdio';

 let args: string[] | undefined;
 if (command) {
  if (Array.isArray(input?.args)) args = input.args.map((x: any) => String(x)).slice(0, 64);
  else if (typeof input?.args === 'string') args = input.args.trim() ? input.args.trim().split(/\s+/).slice(0, 64) : [];
  else args = old?.args || [];
 }

 if (command && [command, ...(args || [])].some(v => v.includes('${secret:'))) throw fail('请在加密环境变量中引用凭据');
 const prevSec = old ? readManagedSecrets(name) : {env: {}, headers: {}};
 // Carry forward masked values only while editing the same endpoint or executable.
 const changedTarget = !!old && (old.url !== url || old.command !== command ||
  JSON.stringify(old.args || []) !== JSON.stringify(args || []));
 if (changedTarget && mode !== 'draft' && input.confirmReset !== true &&
     (Object.keys(prevSec.headers).length || Object.keys(prevSec.env).length)) {
  throw fail('目标已变更，请在编辑中确认清除旧凭据并填写新值', 409);
 }
 const replace = input?.replaceSecrets === true || changedTarget;
 const nextEnv = bare<string>(replace ? {} : prevSec.env);
 const nextHeaders = bare<string>(replace ? {} : prevSec.headers);

 if (Array.isArray(input?.removeEnvKeys)) {
  for (const k of input.removeEnvKeys) delete nextEnv[String(k)];
 }
 if (Array.isArray(input?.removeHeaderKeys)) {
  for (const k of input.removeHeaderKeys) delete nextHeaders[String(k)];
 }
 for (const [k, v] of Object.entries(normalizePairs(input?.env, ENV_KEY_RE, '环境变量'))) {
  if (v !== '') nextEnv[k] = v;
 }
 for (const [k, v] of Object.entries(normalizePairs(input?.headers, HEADER_KEY_RE, '请求头'))) {
  if (!v) continue;
  const previous = Object.keys(nextHeaders).find(h => h.toLowerCase() === k.toLowerCase());
  if (previous) delete nextHeaders[previous];
  nextHeaders[k] = v;
 }

 const keptEnv = url ? {} : nextEnv;
 const keptHeaders = url ? nextHeaders : {};
 const ts = now();
 const meta: ManagedMcpMeta = {
  name,
  ...(String(input?.label ?? old?.label ?? '').trim() ? {label: String(input?.label ?? old?.label).trim().slice(0, 60)} : {}),
  ...(String(input?.description ?? old?.description ?? '').trim() ? {description: String(input?.description ?? old?.description).trim().slice(0, 300)} : {}),
  transport,
  enabled: input?.disabled === true ? false : (input?.enabled === undefined ? (old?.enabled ?? true) : input.enabled !== false),
  ...(url ? {url} : {command, args: args || []}),
  ...normalizeScope({
   audience: input.audience !== undefined ? input.audience : old?.audience,
   sources: input.sources !== undefined ? input.sources : old?.sources,
   spaces: input.spaces !== undefined ? input.spaces : old?.spaces,
  }, true),
  envKeys: Object.keys(keptEnv).sort(),
  headerKeys: Object.keys(keptHeaders).sort(),
  created: old?.created || ts,
  updated: ts,
 };

 if ((hasReferences(keptEnv) || hasReferences(keptHeaders)) && meta.audience.some(a => a !== 'owner')) {
  throw fail('引用私人凭据的 MCP 服务仅限本人，请将可用受众改为本人');
 }
 return {all, old, name, meta, values: {env: keptEnv, headers: keptHeaders}};
}

export function saveMcpServer(input: any, how = '控制台', mode: Exclude<SaveMode, 'draft'> = 'upsert'): McpView {
 const {all, old, name, meta, values} = prepareManaged(input, mode);
 db.exec('SAVEPOINT mcp_save');
 try {
  saveCredential('private', CRED_PREFIX + name, values);
  all[name] = meta;
  setSetting(SETTING_KEY, all);
  db.exec('RELEASE mcp_save');
 } catch (err) {
  db.exec('ROLLBACK TO mcp_save; RELEASE mcp_save');
  throw err;
 }
 invalidateMcpCache();
 event('config', `MCP 服务 ${name} 已${old ? '更新' : '添加'}（${meta.transport}，${how}）`, 'private');
 return {
  ...meta,
  source: 'managed',
  editable: true,
 };
}

export function toggleMcpServer(nameIn: any, enabled: boolean, how = '控制台'): McpView {
 const name = checkName(nameIn);
 const all = readManagedMeta();
 const old = all[name];
 if (!old) throw fail(`未找到可编辑的 MCP 服务：${name}`, 404);
 old.enabled = enabled;
 old.updated = now();
 all[name] = old;
 setSetting(SETTING_KEY, all);
 invalidateMcpCache();
 event('config', `MCP 服务 ${name} 已${enabled ? '启用' : '停用'}（${how}）`, 'private');
 return publicView({...old, source: 'managed', editable: true});
}

export function removeMcpServer(nameIn: any, how = '控制台'): {removed: string} {
 const name = checkName(nameIn);
 const all = readManagedMeta();
 if (!all[name]) throw fail(`未找到可删除的 MCP 服务：${name}`, 404);
 delete all[name];
 setSetting(SETTING_KEY, all);
 db.prepare("DELETE FROM credentials WHERE space_id='private' AND kind=?").run(CRED_PREFIX + name);
 invalidateMcpCache();
 event('config', `MCP 服务 ${name} 已删除（${how}）`, 'private');
 return {removed: name};
}

/** Parses standard Claude Desktop / Cursor / Antigravity / VS Code MCP JSON and saves each valid server. */
export function importMcpJson(raw: any, opts: {audience?: any; sources?: unknown; spaces?: any; how?: string; overwrite?: boolean} = {}) {
 let parsed: any = raw;
 if (typeof raw === 'string') {
  try { parsed = JSON.parse(raw); } catch { throw fail('JSON 格式错误，无法解析'); }
 }
 if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('JSON 顶层必须是对象');
 let entries: [string, any][] = [];
 if (parsed.mcpServers && typeof parsed.mcpServers === 'object') entries = Object.entries(parsed.mcpServers);
 else if (parsed.servers && typeof parsed.servers === 'object') entries = Object.entries(parsed.servers);
 else if (parsed.name && (parsed.url || parsed.serverUrl || parsed.httpUrl || parsed.command)) entries = [[String(parsed.name), parsed]];
 else throw fail('未识别到 mcpServers 或 servers 字段，也不包含单个服务的 name + url/command');

 const existing = registry(ownerView);
 const seen = new Set<string>();
 const imported: string[] = [];
 const updated: string[] = [];
 const skipped: {name: string; reason: string}[] = [];
 for (const [rawName, cfg] of entries) {
  try {
   if (!cfg || typeof cfg !== 'object') { skipped.push({name: rawName, reason: '配置不是对象'}); continue; }
   const name = checkName(rawName);
   if (seen.has(name)) throw fail('同一批次已有此标识');
   seen.add(name);
   const old = existing.get(name)?.view;
   if (old && !old.editable) throw fail('标识已由文件或扩展使用，请更换服务标识');
   if (old && opts.overwrite !== true) throw fail('已存在，默认保留原服务');
   if (!(cfg.url || cfg.serverUrl || cfg.httpUrl || cfg.command)) throw fail('请填写服务地址或命令');
   // A pasted document cannot opt its own server into a webhook connection.
   if (!old && opts.sources === undefined && Array.isArray(cfg.sources) &&
       cfg.sources.some((s: unknown) => typeof s === 'string' && s.startsWith('hook:'))) {
    throw fail('请在导入选项中明确授权 Webhook 连接');
   }
   // Imported documents cannot authorize deletion of masked values or expand an existing grant.
   saveMcpServer({
    name, url: cfg.url ?? cfg.serverUrl ?? cfg.httpUrl, command: cfg.command, args: cfg.args,
    transport: cfg.transport ?? cfg.type, label: cfg.label, description: cfg.description,
    headers: cfg.headers, env: cfg.env, enabled: cfg.enabled, disabled: cfg.disabled,
    audience: old?.audience ?? opts.audience ?? cfg.audience,
    sources: old ? old.sources : opts.sources === undefined ? cfg.sources : opts.sources,
    spaces: old?.spaces ?? opts.spaces ?? cfg.spaces,
   }, opts.how || 'JSON 导入', old ? 'update' : 'upsert');
   if (old) updated.push(name); else imported.push(name);
  } catch (e: any) {
   skipped.push({name: rawName, reason: String(e?.message || e)});
  }
 }
 return {imported, updated, skipped};
}

function resolvedServer(def: Definition, audience: McpAudience): McpServer | null {
 const {name, transport, url, command, args} = def.view;
 const {env, headers} = def.values();
 const values = url ? headers : env;
 // Legacy entries and file/extension definitions may predate the save-time restriction.
 if (audience !== 'owner' && hasReferences(values)) return null;
 const secretKeys = Object.keys(values || {}).filter(key => String(values?.[key]).includes('${secret:'));
 const common = {name, transport, ...(secretKeys.length ? {secretKeys} : {})};
 if (url) return {...common, url: checkUrl(url), headers: interpolateSecrets(headers)};
 return command ? {...common, command, args: args || [], env: interpolateSecrets(env)} : null;
}

/** A host-side probe tests the protocol, never starts a user-supplied command. */
export async function probeMcpServer(target: string | Partial<McpServer>) {
 let server: McpServer | null;
 if (typeof target === 'string') {
  const name = checkName(target);
  const def = registry(ownerView).get(name);
  if (!def) throw fail(`未找到可测试的 MCP 服务：${name}`, 404);
  server = resolvedServer(def, 'owner');
 } else {
  const url = target?.url ? checkUrl(target.url) : undefined;
  const command = String(target?.command || '').trim();
  if (!url && !command) throw fail('测试需要提供 url 或 command');
  const name = target.name || 'draft';
  const draft = target.name && url
   ? prepareManaged(target).values.headers
   : normalizePairs(target.headers, HEADER_KEY_RE, '请求头');
  server = url
   ? {name, transport: inferTransport(target.transport, url) === 'sse' ? 'sse' : 'http', url, headers: interpolateSecrets(draft)}
   : {name, transport: 'stdio', command};
 }
 if (!server) throw fail('MCP 服务配置不完整');
 if (!server.url) {
  if (!server.command || /[\r\n\0]/.test(server.command)) throw fail('command 格式不合法');
  return {ok: false, stage: 'unverified', transport: 'stdio', note: '保存后将在任务容器中启动，请在目标执行器中验证命令和工具。'};
 }
 const {probeRemote} = await import('./mcp-probe.ts');
 return probeRemote(new URL(server.url), server.transport === 'sse' ? 'sse' : 'http', server.headers || {});
}

/** Resolve only the servers the current task and selected harness are allowed to use. */
export function mcpServersFor(task: any, transports?: readonly McpTransport[]): McpServer[] {
 if (transports?.length === 0 || task?.mode === 'distill') return [];
 let origin;
 try { origin = typeof task?.origin === 'string' ? JSON.parse(task.origin) : task?.origin; }
 catch { return []; }
 if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return [];
 // Managed connections expose broker-checked tools only. Never hand a worker a reusable credential.
 if (origin.connectionGrantId) return [];
 const context = {...task, origin};
 const request = requestSource(context);
 if (request === 'overheard') return [];
 const audience = taskAudience(context);
 if (audience === 'guest' && (request !== 'cli' || !origin.cliUser || activeCliTier(origin.cliUser) !== 'friend')) return [];
 let source: McpSource;
 if (request === 'hook') {
  const {hook, hookConnection} = origin;
  if (audience !== 'member' || !validHookOrigin(origin)) return [];
  source = hookConnection === undefined ? `hook:${hook}` : `hook:${hook}:${hookConnection}`;
 } else {
  if (origin.hook !== undefined || origin.hookConnection !== undefined) return [];
  source = request;
 }
 const servers: McpServer[] = [];
 for (const def of registry(task).values()) {
  const view = def.view;
  if (!view.enabled || !view.audience.includes(audience)) continue;
  if (view.sources ? !view.sources.includes(source) : request === 'hook') continue;
  if (view.spaces.length && !view.spaces.includes(task.space_id)) continue;
  if (transports && !transports.includes(view.transport)) continue;
  try {
   const server = resolvedServer(def, audience);
   if (server) servers.push(server);
  } catch {
   // One broken provider must not stop all tasks. Do not log interpolation inputs.
   console.error('[mcp] 服务配置或凭据不可用', view.name);
  }
 }
 return servers;
}
