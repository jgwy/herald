// Named credentials of outside services, for the extensions Herald installs on itself (core/broker/install.ts). Herald
// declares the form itself (owner_config action=secret op=define: a name and its fields, more fields added the same way),
// the dashboard (系统 → 凭据) shows it, the owner fills it in. No code or deploy per service.
// - Definitions: setting `secretForms`. Values: sealed in `credentials` (private, kind `secret:<name>`, one key per field),
//   never returned to a model; a secret field is write-only on the dashboard too.
// - Other ways in: `pbpaste | herald secret set <name> [field]`, or, when he pasted a key into his own chat, op=save with
//   match=<its first characters>: the server takes the value from the request, the model does not write it out again.
// - Read only by server code: `secret('<name>', '<field>')` in the SDK (field 'value' when left out). The install approval
//   lists the names an extension reads.
import type {FastifyInstance} from 'fastify';
import {credential, db, event, getSetting, now, saveCredential, setSetting} from '../store.ts';
import {ownerSeat, ownerSpoke} from '../access/index.ts';
import {profile} from '../profile.mjs';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const NAME = /^[a-z][a-z0-9-]{1,40}$/, KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/, PREFIX = 'secret:';
const MAX = 8192, MAX_FIELDS = 20, MAX_FORMS = 60;
export type SecretField = {key: string, label: string, secret: boolean, required: boolean, placeholder?: string, help?: string};
type Form = {title: string, note: string, fields: SecretField[], updated: string, task?: string};
const ONE: SecretField[] = [{key: 'value', label: '密钥', secret: true, required: true}];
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
 return names().map(name => {
  const f = formOf(name), have = stored(name);
  return {
   name, title: f.title, note: f.note, updated: (db.prepare("SELECT updated FROM credentials WHERE space_id='private' AND kind=?").get(PREFIX + name) as any)?.updated || null,
   missing: f.fields.filter(x => x.required && !have[x.key]).map(x => x.label),
   fields: f.fields.map(x => ({...x, saved: !!have[x.key], ...(values && !x.secret ? {value: have[x.key] || ''} : {})})),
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
 event('config', `凭据表单 ${name} 已${old ? '修改' : '新建'}：${kept.map(x => x.label).join('、')}`, 'private');
 const url = String(getSetting('publicUrl', profile.publicUrl) || '').replace(/\/+$/, '') + '/#/system/secrets';
 return {ok: true, ...listSecrets().find(x => x.name === name)!, fillAt: url, note: `把这个地址给他填：${url}（看板 系统 → 凭据）。填好前 secret() 返回 null`};
}

/** Saves fields of one credential; an empty or missing field keeps what is there. */
export function saveSecret(nameIn: any, values: Record<string, any>, how: string) {
 const name = checkName(nameIn), f = formOf(name), next = {...stored(name)};
 let changed = 0;
 for (const [key, raw] of Object.entries(values || {})) {
  const field = f.fields.find(x => x.key === key);
  if (!field) throw fail(`${name} 没有字段 ${key}（有：${f.fields.map(x => x.key).join('、')}）`);
  const v = String(raw ?? '').trim();
  if (!v) continue;
  if (v.length > MAX) throw fail(`${field.label} 太长（上限 ${MAX} 字）`);
  next[key] = v;
  changed++;
 }
 if (!changed) throw fail('没有要保存的内容');
 saveCredential('private', PREFIX + name, next);
 event('config', `凭据 ${name} 已保存（${how}）`, 'private');
 return {ok: true, name, missing: f.fields.filter(x => x.required && !next[x.key]).map(x => x.label)};
}
export function removeSecret(nameIn: any, how: string) {
 const name = checkName(nameIn), all = forms();
 if (!names().includes(name)) throw fail(`没有名为 ${name} 的凭据`, 404);
 db.prepare("DELETE FROM credentials WHERE space_id='private' AND kind=?").run(PREFIX + name);
 delete all[name];
 setSetting('secretForms', all);
 event('config', `凭据 ${name} 已删除（${how}）`, 'private');
 return {ok: true, removed: name};
}

/** owner_config action=secret. Declaring a form is open to any task the owner started (it holds no value); the rest needs
 *  his own seat. Values never go out. */
export function secretAction(w: any, b: any) {
 const t = w.task, op = String(b.op || 'list');
 let o: any = {};
 try { o = JSON.parse(t.origin || '{}'); } catch {}
 if (!ownerSpoke(t)) throw fail('只有本人自己发起的任务能管理凭据', 403);
 const seat = ownerSeat(o) || o.platform === 'dashboard';
 // Dropping a field deletes its saved value, so that part needs his own seat too.
 if (op === 'define' && (seat || !b.drop?.length)) return define(b, t.id);
 if (!seat) throw fail('群里只能用 op=define 加字段；查看、保存、删除凭据只在本人私聊、看板或本人命令行里', 403);
 if (op === 'list') return {secrets: listSecrets(), how: '扩展里用 SDK 的 secret(\'<名字>\', \'<字段>\') 读取；值不会返回给任务'};
 if (op === 'remove') return removeSecret(b.name, '本人在对话里');
 if (op !== 'save') throw fail('op 只能是 list / define / save / remove');
 const match = String(b.match || '').trim();
 if (match.length < 6) throw fail('match 填这把凭据开头的 6 个以上字符，值由服务端从这条请求里取');
 const found = [...new Set(String(t.prompt).match(/[A-Za-z0-9_\-.~+/=]{8,}/g) || [])].filter(x => x.startsWith(match));
 if (!found.length) throw fail('这条请求里没有以它开头的凭据；请他重新发一次，或在看板 系统 → 凭据 里填', 404);
 if (found.length > 1) throw fail('有多个以它开头的字符串，match 多给几位', 409);
 return saveSecret(b.name, {[String(b.field || 'value')]: found[0]}, '本人私聊里发来');
}

/** Dashboard API (login-protected like the rest of /api). */
export function secretRoutes(app: FastifyInstance) {
 app.get('/api/secrets', async () => ({secrets: listSecrets(true)}));
 app.put('/api/secrets/:name', async (req: any) => { saveSecret(req.params.name, req.body || {}, '看板'); return {secrets: listSecrets(true)}; });
 app.delete('/api/secrets/:name', async (req: any) => { removeSecret(req.params.name, '看板'); return {secrets: listSecrets(true)}; });
}
