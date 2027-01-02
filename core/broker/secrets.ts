import {getLocale, type LocalePack, localeForOrigin, t as tr, translate} from '../i18n/server.ts';
import {localizeChinese} from '../i18n/shared.ts';
// External service credentials. Define the form with owner_config action=secret op=define.
// The owner supplies values through dashboard settings.
// - Definitions: setting `secretForms`. Values: sealed in `credentials` (private, kind `secret:<name>`, one key per field),
//   never returned to a model; a secret field is write-only on the dashboard too.
// - Other ways in: `pbpaste | herald secret set <name> [field]`, or, when he pasted a key into his own chat, op=save with
//   match=<its first characters>: the server takes the value from the request, the model does not write it out again.
// - Read only by server code: `secret('<name>', '<field>')` in the SDK (field 'value' when left out).
import {closeSync, constants as fsc, existsSync, fstatSync, openSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {createHmac, hkdfSync} from 'node:crypto';
import {relative, resolve} from 'node:path';
import type {FastifyInstance} from 'fastify';
import {credential, db, event, getSetting, master, now, saveCredential, setSetting} from '../store.ts';
import {approvedSecretAction, ownerApproved, ownerSpoke, requireApproval} from '../access/index.ts';
import {requireRole} from '../auth/guard.ts';
import {sessionHome, workspaceOf} from '../container/files.ts';
import {enqueue} from '../conversation/collab.ts';
import {ownerInbox} from './desk.ts';
import {profile} from '../profile.mjs';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const NAME = /^[a-z][a-z0-9-]{1,40}$/, KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/, PREFIX = 'secret:';
const MAX = 8192, MAX_FIELDS = 20, MAX_FORMS = 60;
export type SecretField = {key: string, label: string, secret: boolean, required: boolean, placeholder?: string, help?: string};
type Form = {locales?:LocalePack, title: string, note: string, fields: SecretField[], updated: string, task?: string};
const ONE: SecretField[] = [{key: 'value', get label() { return tr("Secret key", "密钥"); }, secret: true, required: true}];
// No prototype: a name such as `constructor` must not look defined or filled.
const bare = <T>(o: any): Record<string, T> => Object.assign(Object.create(null), o || {});
const forms = () => bare<Form>(getSetting('secretForms', {}));
const formOf = (n: string): Form => forms()[n] || {title: n, note: '', fields: ONE, updated: ''};
const stored = (n: string) => bare<string>(credential('private', PREFIX + n));
const checkName = (n: any) => { const s = String(n || '').trim(); if (!NAME.test(s)) throw fail('凭据名只能是小写字母、数字和连字符，字母开头'); return s; };
const text = (v: any, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** A field of a named credential, or null. Server code only. */
export const secret = (name: string, field = 'value'): string | null => stored(name)[field] || null;

const names = () => [...new Set([...Object.keys(forms()), ...(db.prepare("SELECT kind FROM credentials WHERE space_id='private' AND kind LIKE 'secret:%'").all() as any[]).map(r => r.kind.slice(PREFIX.length))])].sort();
/** For the dashboard, the CLI and op=list: definitions and which fields are filled. Values of plain fields only with `values`. */
export function listSecrets(values = false) {
 const locale = getLocale();
 const pickLabel = (pack: LocalePack | undefined, key: string) => {
  if (!pack) return undefined;
  const direct = pack[locale]?.[key];
  if (typeof direct === 'string' && direct) return direct;
  if (locale === 'zh-HK' || locale === 'zh-TW') {
   const zh = pack['zh-CN']?.[key];
   if (typeof zh === 'string' && zh) return localizeChinese(zh, locale);
  }
  const en = pack.en?.[key];
  return typeof en === 'string' && en ? en : undefined;
 };
 return names().map(name => {
  const f = formOf(name), have = stored(name);
  const fields = f.locales ? f.fields.map(x => ({...x, label: pickLabel(f.locales, 'field.' + x.key) || x.label})) : f.fields;
  return {
   name, title: f.title, note: pickLabel(f.locales, 'note') || f.note, updated: (db.prepare("SELECT updated FROM credentials WHERE space_id='private' AND kind=?").get(PREFIX + name) as any)?.updated || null,
   missing: fields.filter(x => x.required && !have[x.key]).map(x => x.label),
   fields: fields.map(x => ({...x, saved: !!have[x.key], ...(values && !x.secret ? {value: have[x.key] || ''} : {})})),
  };
 });
}

/** Creates a form or adds/changes fields. A field once secret stays secret, so a redefinition never shows a saved value. */
function define(b: any, task: string) {
 const name = checkName(b.name), all = forms(), old = all[name];
 const list = Array.isArray(b.fields) ? b.fields : [];
 if (!old && !list.length) throw fail('fields 至少要有一个字段：[{key,label,secret,required}]');
 if (!old && Object.keys(all).length >= MAX_FORMS) throw fail('凭据表单太多了，先删掉不用的');
 // An undefined name that already holds a value keeps its single field.
 const fields: SecretField[] = old ? [...old.fields] : names().includes(name) ? [...ONE] : [];
 for (const x of list) {
  const key = String(x?.key || '');
  if (!KEY.test(key)) throw fail(`字段 key 不对：${key}（字母开头，字母、数字、下划线）`);
  const i = fields.findIndex(y => y.key === key), was = fields[i];
  const next: SecretField = {
   key, label: text(x.label, 60) || was?.label || key, secret: was?.secret || x.secret !== false, required: x.required === undefined ? was?.required ?? true : x.required === true,
   ...(text(x.placeholder, 120) || was?.placeholder ? {placeholder: text(x.placeholder, 120) || was?.placeholder} : {}),
   ...(text(x.help, 200) || was?.help ? {help: text(x.help, 200) || was?.help} : {}),
  };
  if (i >= 0) fields[i] = next; else fields.push(next);
 }
 const drop = new Set<string>((Array.isArray(b.drop) ? b.drop : []).map(String)), kept = fields.filter(x => !drop.has(x.key));
 if (!kept.length) throw fail('至少留一个字段；整个不要了用 op=remove');
 if (kept.length > MAX_FIELDS) throw fail(`字段太多（上限 ${MAX_FIELDS}）`);
 all[name] = {title: text(b.title, 60) || old?.title || name, note: text(b.note, 300) || old?.note || '', fields: kept, updated: now(), task};
 setSetting('secretForms', all);
 // A dropped field's value goes with it (it could otherwise come back under a new, non-secret definition).
 const have = stored(name);
 if ([...drop].some(k => k in have)) saveCredential('private', PREFIX + name, Object.fromEntries(Object.entries(have).filter(([k]) => !drop.has(k))));
 event('config', tr("Credential form {name} {second}: {third}", "凭据表单 {name} 已{second}：{third}", {name, second: old ? tr('updated','修改') : tr('created','新建'), third: kept.map(x => x.label).join('、')}), 'private');
 const url = String(getSetting('publicUrl', profile.publicUrl) || '').replace(/\/+$/, '') + '/#/system/secrets';
 return {ok: true, ...listSecrets().find(x => x.name === name)!, fillAt: url, note: tr("Fill out this form in System → Credentials: {url}. Until then secret() returns null.", "把这个地址给他填：{url}（看板 系统 → 凭据）。填好前 secret() 返回 null", {url})};
}

/** Normalize before requesting approval and only include fields that will be written. */
function validatedPatch(name: string, values: Record<string, any>) {
 const f = formOf(name), patch: Record<string, string> = Object.create(null);
 for (const [key, raw] of Object.entries(values || {})) {
  const field = f.fields.find(x => x.key === key);
  if (!field) throw fail(`${name} 没有字段 ${key}（有：${f.fields.map(x => x.key).join('、')}）`);
  const v = String(raw ?? '').trim();
  if (!v) continue;
  if (v.length > MAX) throw fail(`${field.label} 太长（上限 ${MAX} 字）`);
  patch[key] = v;
 }
 if (!Object.keys(patch).length) throw fail('没有要保存的内容');
 return patch;
}

/** Saves fields of one credential; an empty or missing field keeps what is there. */
export function saveSecret(nameIn: any, values: Record<string, any>, how: string) {
 const name = checkName(nameIn), f = formOf(name);
 const next = {...stored(name), ...validatedPatch(name, values)};
 saveCredential('private', PREFIX + name, next);
 event('config', tr("Credential {name} saved ({how}).", "凭据 {name} 已保存（{how}）", {name, how}), 'private');
 return {ok: true, name, missing: f.fields.filter(x => x.required && !next[x.key]).map(x => x.label)};
}
export function removeSecret(nameIn: any, how: string) {
 const name = checkName(nameIn), all = forms();
 if (!names().includes(name)) throw fail(`没有名为 ${name} 的凭据`, 404);
 db.prepare("DELETE FROM credentials WHERE space_id='private' AND kind=?").run(PREFIX + name);
 delete all[name];
 setSetting('secretForms', all);
 event('config', tr("Credential {name} deleted ({how}).", "凭据 {name} 已删除（{how}）", {name, how}), 'private');
 return {ok: true, removed: name};
}

const MAX_SECRET_FILE_BYTES = 64 * 1024;
function resolveTaskFile(t: any, p: string): string {
 const raw = String(p || '').trim();
 if (!raw || raw.includes('\0')) throw fail(tr("Invalid file path: {p}", "无效文件路径：{p}", {p}));
 const ws = workspaceOf(t), sess = sessionHome(t);
 let base: string, sub: string;
 if (raw === '/session' || raw.startsWith('/session/')) { base = sess; sub = raw.slice('/session'.length).replace(/^\/+/, ''); }
 else if (raw === '/workspace' || raw.startsWith('/workspace/')) { base = ws; sub = raw.slice('/workspace'.length).replace(/^\/+/, ''); }
 else { base = ws; sub = raw; }
 if (!existsSync(base)) throw fail(tr("Missing task directory: {base}", "任务目录不存在：{base}", {base}));
 const candidate = resolve(base, sub);
 if (!existsSync(candidate)) throw fail(tr("File not found: {raw}", "找不到文件：{raw}", {raw}), 404);
 const realBase = realpathSync(base), real = realpathSync(candidate), rel = relative(realBase, real);
 if (!rel || rel.startsWith('..')) throw fail(tr("Path outside the allowed directory: {raw}", "文件路径越界：{raw}", {raw}), 403);
 return real;
}
function readVerifiedSecretFile(filePath: string, label: string): string {
 const fd = openSync(filePath, fsc.O_RDONLY | (fsc.O_NOFOLLOW || 0) | (fsc.O_NONBLOCK || 0));
 try {
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > MAX_SECRET_FILE_BYTES) throw fail(tr("Expected a regular file up to 64 KB: {label}", "不是普通文件或超过 64 KB 上限：{label}", {label}), 400);
  return readFileSync(fd, 'utf8');
 } finally {
  closeSync(fd);
 }
}
function dotGet(obj: any, path: string): any {
 let cur = obj;
 for (const k of String(path || '').split('.').filter(Boolean)) {
  if (cur == null || typeof cur !== 'object') return undefined;
  cur = cur[k];
 }
 return cur;
}

/** owner_config action=secret. Owner-initiated tasks may manage all ops; owner-approved requests may run define/list/save
 *  (overwriting an existing non-empty field still waits for direct owner approval). Field and form deletion stay owner-only.
 *  op=save accepts `file` (with optional jsonKey/jsonMap, auto-deleted unless keepFile=true), `values`/`value`, or
 *  `match` (extracted from the task prompt). Secret values are never returned or logged. */
export async function secretAction(w: any, b: any) {
 const t = w.task, op = String(b.op || 'list'), directOwner = ownerSpoke(t);
 if (!directOwner && !(ownerApproved(t) && approvedSecretAction(b))) throw fail('删除凭据或字段仅限本人发起，其他凭据操作需要本人批准', 403);
 if (op === 'define') return define(b, t.id);
 if (op === 'list') return {secrets: listSecrets(), how: tr("Use secret('<name>', '<field>') in an extension. Tasks never receive the value.", "扩展里用 SDK 的 secret('<名字>', '<字段>') 读取；值不会返回给任务")};
 if (op === 'remove') return removeSecret(b.name, tr("Owner in chat", "本人在对话里"));
 if (op !== 'save') throw fail('op 只能是 list / define / save / remove');
 const saveFromTask = async (vals: Record<string, any>, how: string) => {
  const name = checkName(b.name);
  if (directOwner) return saveSecret(name, vals, how);
  const patch = validatedPatch(name, vals), keys = Object.keys(patch).sort();
  const before = stored(name);
  const overwrite = keys.filter(k => !!before[k]);
  if (overwrite.length) {
   // Bind the complete patch, including previously empty fields, without storing a
   // guessable digest of low-entropy credentials or disclosing values in the summary.
   const key = hkdfSync('sha256', master, '', 'credential-overwrite/v1', 32);
   const changes = keys.map(k => [k, before[k] ?? null, patch[k]]);
   const fp = createHmac('sha256', key).update(JSON.stringify([name, changes])).digest('hex');
   await requireApproval(t, 'secret', fp, translate(localeForOrigin({ownerDM:true}), "Overwrite existing fields of credential {name}: {second}", "覆盖已有凭据 {name} 的字段：{second}", {name, second: overwrite.join('、')}));
  }
  // Only the synchronous compare and write share a transaction. Other fields may
  // have changed independently, so merge into the current credential.
  db.exec('SAVEPOINT secret_write');
  try {
   const current = stored(name);
   if (keys.some(k => current[k] !== before[k])) throw fail('凭据字段在等待批准期间已修改，请重新确认后提交', 409);
   const result = saveSecret(name, patch, how);
   db.exec('RELEASE secret_write');
   return result;
  } catch (err) {
   db.exec('ROLLBACK TO secret_write; RELEASE secret_write');
   throw err;
  }
 };
 const notifySaved = (keys: string[], file: boolean) => {
  const to = ownerInbox();
  if (!to) return;
  const locale=localeForOrigin(to);
  const how = file ? translate(locale,'Task file','任务文件写入') : translate(locale,'Direct task input','任务直接写入');
  enqueue(to, translate(locale, "Credential {name} updated ({how}). Fields: {third}. Values were kept out of chat and logs.", "凭据 {name} 已更新（{how}；字段：{third}；值未进入聊天或日志）。", {name: b.name, how, third: keys.join('、')}), {kind: 'notice', taskId: t.id});
 };
 if (b.file) {
  const filePath = resolveTaskFile(t, String(b.file));
  const raw = readVerifiedSecretFile(filePath, String(b.file));
  let vals: Record<string, any> = {};
  if (b.jsonMap && typeof b.jsonMap === 'object' && !Array.isArray(b.jsonMap)) {
   let parsed: any;
   try { parsed = JSON.parse(raw); } catch { throw fail(tr("Invalid JSON in file: {file}", "文件不是合法 JSON：{file}", {file: b.file}), 400); }
   for (const [field, jp] of Object.entries(b.jsonMap)) {
    const v = dotGet(parsed, String(jp));
    if (v !== undefined && v !== null && String(v).trim()) vals[field] = v;
   }
  } else if (b.jsonKey) {
   let parsed: any;
   try { parsed = JSON.parse(raw); } catch { throw fail(tr("Invalid JSON in file: {file}", "文件不是合法 JSON：{file}", {file: b.file}), 400); }
   const v = dotGet(parsed, String(b.jsonKey));
   if (v === undefined || v === null || !String(v).trim()) throw fail(tr("JSON field not found: {jsonKey}", "JSON 中找不到字段：{jsonKey}", {jsonKey: b.jsonKey}), 400);
   vals[String(b.field || 'value')] = v;
  } else {
   vals[String(b.field || 'value')] = raw.trim();
  }
  const r = await saveFromTask(vals, tr("Task file", "任务文件写入"));
  if (b.keepFile !== true) { try { rmSync(filePath, {force: true}); } catch {} }
  notifySaved(Object.keys(vals),true);
  return r;
 }
 if ((b.values && typeof b.values === 'object' && !Array.isArray(b.values)) || b.value !== undefined) {
  const vals = b.values && typeof b.values === 'object' && !Array.isArray(b.values)
   ? b.values
   : {[String(b.field || 'value')]: b.value};
  const r = await saveFromTask(vals, tr("Direct task input", "任务直接写入"));
  notifySaved(Object.keys(vals),false);
  return r;
 }
 const match = String(b.match || '').trim();
 if (match.length < 6) throw fail('op=save 请传 file（+ 可选 jsonKey/jsonMap）、values / value，或 match（凭据开头 6 位以上字符）');
 const found = [...new Set(String(t.prompt).match(/[A-Za-z0-9_\-.~+/=]{8,}/g) || [])].filter(x => x.startsWith(match));
 if (!found.length) throw fail('这条请求里没有以它开头的凭据；请重新发一次，或传 file/values，或在看板 系统 → 凭据 里填', 404);
 if (found.length > 1) throw fail('有多个以它开头的字符串，match 多给几位', 409);
 const vals = {[String(b.field || 'value')]: found[0]};
 return saveFromTask(vals, tr("Chat", "对话里发来"));
}

/** Dashboard API (login-protected like the rest of /api). */
export function secretRoutes(app: FastifyInstance) {
 app.get('/api/secrets', async (req: any) => { requireRole(req, ['owner']); return {secrets: listSecrets(true)}; });
 app.put('/api/secrets/:name', async (req: any) => { requireRole(req, ['owner']); saveSecret(req.params.name, req.body || {}, tr("Dashboard", "看板")); return {secrets: listSecrets(true)}; });
 app.delete('/api/secrets/:name', async (req: any) => { requireRole(req, ['owner']); removeSecret(req.params.name, tr("Dashboard", "看板")); return {secrets: listSecrets(true)}; });
}
