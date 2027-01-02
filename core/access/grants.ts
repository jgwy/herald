import {localeForUser,translate,t} from '../i18n/server.ts';
// Standing grants (预先授权): the owner says once that a kind of operation may go ahead without asking him each time,
// e.g. "work requests from this agent in this company", "merging PRs in my own tasks", "GitLab pushes for members'
// requests". A grant names what it covers, where, for whom, how often per day and until when. The gates that would
// otherwise wait for him ask here first (requireApproval in approvals.ts, work requests in inbound.ts and the broker's
// /request, delegated writes in policy.ts tool.write); everything else the server enforces stays as it is.
// What a grant may cover (`what`):
//   request          a work request (someone's /任务 or a task's request_work) is approved at once
//   <gate>:<op>      one kind of single operation (requireApproval with that op), e.g. github:merge; <gate>:* for all
//   write:<tool>     a write a delegated or granted request may make besides daily chat work, e.g. write:gitlab
// Never covered (NEVER_GRANTED): deletions, force pushes, making something public, adding people, extension installs and
// credentials. A gate that names no op is never covered. Only the owner himself adds or removes a grant (ownerSpoke).
// Every use is an `operations` row (tool `grant:<id>`) and an event; the owner sees one line a day in his brief.
import {db, getSetting, setSetting, now, event} from '../store.ts';
import {requestSource,taskOrigin as origin} from './authority.ts';
import {ownerSpoke, fromHook, validHookOrigin} from './who.ts';
import {randomBytes} from 'node:crypto';

type Sender = {platform: string, appId: string, senderId: string};
export type Grant = {
 id: string, name: string, what: string[], where: string[], who: (string | Sender)[],
 perDay?: number, amountPerDay?: number, expires: string, created: string,
};
const SETTING = 'standingGrants';
const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

/** Operations no grant can cover: each stays one decision of the owner's (and some are refused in code anyway). */
export const NEVER_GRANTED = [/delete|remove|destroy/i, /force/i, /public|visibility/i, /invite|people|member|collaborator|admin/i, /^extension/i, /secret|credential|token|password|login/i];
export const neverGranted = (key: string) => NEVER_GRANTED.some(r => r.test(key));
/** Named senders are bound to the identity namespace of one channel and bot. */
export const ASKER_KINDS = ['owner', 'members', 'agents', 'any'];
const WHAT_SHAPE = /^(request|write:[\w.-]+|[\w.-]+:(\*|[\w.-]+))$/;
const HOOK_WHERE_SHAPE = /^hook:[a-z0-9][a-z0-9_.-]{0,79}(?::[a-z0-9][a-z0-9_.-]{0,79})?$/;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const DAY_MS = 86400e3;

export const grants = (): Grant[] => getSetting(SETTING, []) || [];
const live = (g: Grant) => !g.expires || Date.parse(g.expires) > Date.now();

// ---- who and where

/** The asker of a task as a grant sees it: the owner himself, another agent, or a member (a person). */
function askerKind(task: any) {
 if (ownerSpoke(task)) return 'owner';
 return origin(task).senderType === 'app' ? 'agent' : 'member';
}
/** Explicit hook scopes carried by a valid webhook task (e.g. hook:desk and hook:desk:west). */
function hookScopesFor(o: any): string[] {
 if (!validHookOrigin(o)) return [];
 const scopes = [`hook:${o.hook}`];
 if (o.hookConnection) scopes.push(`hook:${o.hook}:${o.hookConnection}`);
 return scopes;
}
/** Tasks no grant applies to: CLI members and visitors, invalid webhook origins, overheard rounds, knowledge rounds.
 *  Valid webhook tasks remain excluded by default unless a grant explicitly binds a matching hook:<ext>[:<conn>] scope. */
function outOfReach(task: any) {
 const o = origin(task);
 const friend = !!o.cli && o.cliUser !== 'owner';
 const invalidHook = fromHook(o) && !validHookOrigin(o);
 return task?.space_id === 'guest' || invalidHook || o.requestedFromListen || requestSource(task) === 'overheard' || task?.mode === 'distill' || friend;
}
function whoMatches(g: Grant, task: any) {
 const kind = askerKind(task);
 if (g.who.includes('any')) return true;
 if (g.who.includes(kind === 'owner' ? 'owner' : kind + 's')) return true;
 if (kind === 'owner') return false;
 const o = origin(task);
 return g.who.some(x => isSender(x) && x.platform === o.platform && x.senderId === o.senderId && (
  fromHook(o) ? x.appId === o.hook || (o.hookConnection && x.appId === `${o.hook}:${o.hookConnection}`)
   : x.appId === o.appId
 ));
}
function whereMatches(g: Grant, task: any) {
 const o = origin(task);
 const where = list(g.where);
 const places = where.length ? where : list((g as any).scope);
 if (fromHook(o)) {
  // Default grants (empty where, space IDs, or chat IDs) never cover webhooks; require an explicit hook scope.
  const hookScopes = hookScopesFor(o);
  return hookScopes.length > 0 && hookScopes.some(s => places.includes(s));
 }
 if (!places.length) return true;
 return [task.space_id, o.configSpace, o.chatId].some(x => x && !String(x).startsWith('hook:') && places.includes(x));
}
function whatMatches(g: Grant, key: string) {
 const gate = key.split(':')[0];
 return g.what.includes(key) || (key.includes(':') && !key.startsWith('write:') && g.what.includes(gate + ':*'));
}
/** The live grants that cover `key` for this task (who, where, what), first added first. */
function covering(task: any, key: string) {
 if (!task || outOfReach(task) || neverGranted(key)) return [];
 return grants().filter(g => live(g) && whoMatches(g, task) && whereMatches(g, task) && whatMatches(g, key));
}

// ---- uses and limits

// Release an operation's reservation in the same SQLite transaction as its known failure,
// including approval waits recovered at startup. Pending and uncertain writes stay charged.
db.exec(`CREATE TRIGGER IF NOT EXISTS release_failed_grant_write AFTER UPDATE OF status ON operations
 WHEN NEW.status='failed' BEGIN
 UPDATE operations SET status='released' WHERE id='grant-write:' || NEW.id AND status='write';
 END`);

db.exec("CREATE INDEX IF NOT EXISTS operations_grant_usage ON operations(tool,created) WHERE status IN ('write','approved')");
const USES_SINCE_SQL = `SELECT COUNT(*) FILTER (WHERE status='approved') n,
 COALESCE(SUM(MAX(0,COALESCE(json_extract(result,'$.amount'),0))),0) amount
 FROM operations WHERE tool=? AND created>=? AND status IN ('write','approved')`;
const USES_SQL = "SELECT task_id,status,result,created FROM operations WHERE tool LIKE 'grant:%' AND created>=? ORDER BY created DESC LIMIT ?";
/** Uses of a grant in the last 24 hours: approvals counted against perDay, metered amounts against amountPerDay. */
function usedToday(g: Grant) {
 const since = new Date(Date.now() - DAY_MS).toISOString();
 const row = db.prepare(USES_SINCE_SQL).get('grant:' + g.id, since)!;
 return {count: Number(row.n), amount: Number(row.amount)};
}
/** Why this grant can't take one more use now, or null. */
function overLimit(g: Grant, kind: 'approved' | 'write', amount: number) {
 if (!Number.isFinite(amount) || amount < 0) throw fail('授权用量必须是非负有限数');
 if ((kind !== 'approved' || g.perDay == null) && (g.amountPerDay == null || amount === 0)) return null;
 const used = usedToday(g);
 if (kind === 'approved' && g.perDay != null && used.count >= g.perDay) return `今天已用满 ${g.perDay} 次`;
 if (g.amountPerDay != null && amount > 0 && used.amount + amount > g.amountPerDay) return `今天的额度 ${g.amountPerDay} 已用 ${used.amount}，这次 ${amount} 会超出`;
 return null;
}
function record(g: Grant, task: any, kind: 'approved' | 'write', key: string, summary: string, amount = 0, operationId?: string) {
 const id = operationId ? 'grant-write:' + operationId : randomBytes(8).toString('hex');
 const result = JSON.stringify({grant: g.id, name: g.name, key, amount, summary: summary.slice(0, 300)});
 db.prepare(`INSERT INTO operations(id,task_id,tool,status,result,created) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE
  SET tool=excluded.tool,status=excluded.status,result=excluded.result,created=excluded.created WHERE operations.status='released'`).run(id, task.id, 'grant:' + g.id, kind, result, now());
 event('grant', t('Standing grant “{name}” allowed {key} — {summary}', '预先授权「{name}」放行（{key}）：{summary}',
  {name:g.name, key, summary:summary.slice(0, 160)}), task.space_id, task.id);
}

/** A grant that lets this single operation go ahead without asking (used and recorded), or null when none does or
 *  the day's limit is reached (then the caller asks the owner as before). */
export function useGrant(task: any, key: string, summary: string, amount = 0): Grant | null {
 for (const g of covering(task, key)) {
  if (overLimit(g, 'approved', amount)) continue;
  record(g, task, 'approved', key, summary, amount);
  return g;
 }
 return null;
}

const APPROVE_BY_GRANT_SQL = "UPDATE tasks SET status='queued',approved=?,updated=?,origin=json_set(origin,'$.grant',?,'$.delegated',json(?)) WHERE id=? AND status='awaiting_approval'";
/** A work request that waits for the owner: approved at once when a grant covers `request` for its asker and place.
 *  Someone else's request becomes delegated work (daily chat work plus the grant's write:<tool>; writing out to the
 *  internet only with write:web, never as the owner); the owner's own stays his. The caller starts it and tells the chat. */
export function grantRequest(taskId: string): Grant | null {
 const task: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
 if (task?.status !== 'awaiting_approval') return null;
 const g = useGrant(task, 'request', String(task.title || ''));
 if (!g) return null;
 const delegated = askerKind(task) !== 'owner';
 db.prepare(APPROVE_BY_GRANT_SQL).run(now(), now(), g.id, String(delegated), task.id);
 return g;
}

/** A grant lets this task make writes with `tool` beyond daily chat work (a pure check; see grantWrite). */
export const grantCovers = (task: any, tool: string) => covering(task, 'write:' + tool).length > 0;
/** Records a write made under a grant; throws (403) when no grant covers it or its day's amount would be exceeded. */
export function grantWrite(task: any, tool: string, summary: string, amount = 0, operationId?: string) {
 const all = covering(task, 'write:' + tool);
 if (!all.length) throw fail(`没有预先授权覆盖 ${tool} 写入`, 403);
 const g = all.find(x => !overLimit(x, 'write', amount));
 if (!g) throw fail(`预先授权「${all[0].name}」${overLimit(all[0], 'write', amount)}；这次要本人批准，用 request_work 登记`, 403);
 record(g, task, 'write', 'write:' + tool, summary, amount, operationId);
 return g;
}
/** What a task may write under grants (for its turn note): the grant that approved it and the covered tools. */
export function grantView(task: any) {
 const o = origin(task);
 const tools = new Set<string>();
 if (outOfReach(task)) return null;
 for (const g of grants()) {
  if (!live(g) || !whoMatches(g, task) || !whereMatches(g, task)) continue;
  for (const w of g.what) if (w.startsWith('write:')) tools.add(w.slice(6));
 }
 const by = o.grant ? grants().find(g => g.id === o.grant) : null;
 if (!by && !tools.size) return null;
 return {name: by?.name || '', writes: [...tools]};
}

// ---- the owner's commands (owner_config action=grant)

const list = (v: any): string[] => (Array.isArray(v) ? v : v == null ? [] : String(v).split(/[,，、\s]+/)).map(String).map(s => s.trim()).filter(Boolean);
function isSender(x: unknown): x is Sender {
 if (!x || typeof x !== 'object') return false;
 const sender = x as Partial<Sender>;
 return [sender.platform, sender.appId, sender.senderId].every(id => typeof id === 'string' && !!id && id.trim() === id);
}
// A name or sender id the owner gave, resolved to the identities it has asked from (one per app). Refused when one
// app has two different senders by that name, or nobody by it has asked yet.
const SENDERS_SQL = "SELECT DISTINCT json_extract(origin,'$.platform') platform,json_extract(origin,'$.appId') appId,"
 + "json_extract(origin,'$.senderId') senderId FROM tasks WHERE (json_extract(origin,'$.senderId')=? OR json_extract(origin,'$.senderName')=?)"
 + " AND json_extract(origin,'$.appId') IS NOT NULL AND json_extract(origin,'$.senderId') IS NOT NULL";
function resolveSender(who: string): Sender[] {
 const found = (db.prepare(SENDERS_SQL).all(who, who) as any[]).filter(isSender);
 if (!found.length) throw fail(`找不到「${who}」发起过的请求：具名授权按来源消息里的 platform、appId、senderId 记，请给这三项，或等他先发一条`);
 const apps = new Set(found.map(x => `${x.platform}\n${x.appId}`));
 if (apps.size < found.length) throw fail(`「${who}」对应多个人，请改给 {platform,appId,senderId}`);
 return found.map(x => ({platform: x.platform, appId: x.appId, senderId: x.senderId}));
}
function grantSubjects(value: unknown): Grant['who'] {
 const items = Array.isArray(value) ? value : typeof value === 'string' ? list(value) : [];
 return items.flatMap((x): Grant['who'] => {
  if (typeof x === 'string' && ASKER_KINDS.includes(x)) return [x];
  if (isSender(x)) return [{platform: x.platform, appId: x.appId, senderId: x.senderId}];
  if (typeof x === 'string' && x.trim()) return resolveSender(x.trim());
  throw fail('具名授权须提供发起者的 platform、appId、senderId，可从已确认的来源消息查到');
 });
}
const positive = (v: any, what: string) => {
 if (v == null || v === '') return undefined;
 const n = Number(v);
 if (!Number.isFinite(n) || n <= 0) throw fail(`${what} 要是正数`);
 return n;
};
function expiry(b: any) {
 if (b.expires) {
  const t = Date.parse(String(b.expires));
  if (!Number.isFinite(t) || t <= Date.now()) throw fail('expires 要是将来的时间（ISO）');
  return new Date(Math.min(t, Date.now() + MAX_DAYS * DAY_MS)).toISOString();
 }
 const days = positive(b.days, 'days') ?? DEFAULT_DAYS;
 return new Date(Date.now() + Math.min(days, MAX_DAYS) * DAY_MS).toISOString();
}
/** The checks a new grant passes: known shapes, nothing never-granted, and a place unless it is only the owner's own. */
function validGrant(b: any): Omit<Grant, 'id' | 'created'> {
 const name = String(b.name || '').trim().slice(0, 60);
 const what = list(b.what);
 const who = grantSubjects(b.who);
 const where = list(b.where ?? b.scope);
 if (!name) throw fail('name 为空：给这条授权起个名字');
 if (!what.length) throw fail('what 为空：request、<闸门>:<操作>（如 github:merge）或 write:<工具>（如 write:gitlab）');
 const odd = what.find(x => !WHAT_SHAPE.test(x));
 if (odd) throw fail(`what 里的 ${odd} 不认识：只能是 request、<闸门>:<操作> 或 write:<工具>`);
 const badHookWhere = where.find(x => x.startsWith('hook:') && !HOOK_WHERE_SHAPE.test(x));
 if (badHookWhere) throw fail(`where 里的 hook 作用域 ${badHookWhere} 格式无效：应为 hook:<扩展名> 或 hook:<扩展名>:<连接名>`);
 const banned = what.find(neverGranted);
 if (banned) throw fail(`${banned} 不能预先授权：删除、强推、公开、加人、装扩展和凭据每次都要本人批准`, 403);
 // GitHub writes use the owner's account and only his own tasks make them (core/tools/github.ts): no grant widens that.
 if (what.includes('write:github')) throw fail('GitHub 写入只在本人自己的任务里做，不能授权给别人；要免批的是本人任务里的某类操作，用 github:<操作>（如 github:merge）', 403);
 if (!who.length) throw fail(`who 为空：${ASKER_KINDS.join(' / ')}，或 {platform,appId,senderId}`);
 if (!where.length && who.some(x => x !== 'owner')) throw fail('who 不只是本人时要给 where（场景 id 或群 id）');
 return {name, what, who, where, perDay: positive(b.perDay, 'perDay'), amountPerDay: positive(b.amountPerDay, 'amountPerDay'), expires: expiry(b)};
}
/** A grant as the owner reads it, with today's uses. */
function shown(g: Grant) {
 const needsRebind = g.who.filter(x => typeof x === 'string' && !ASKER_KINDS.includes(x));
 return {...g, usedToday: usedToday(g), expired: !live(g), ...(needsRebind.length ? {
  needsRebind, notice: t('These legacy senders are disabled. Add them again using platform, appId and senderId from the source message.',
   '这些旧具名主体已停用，请用来源消息的 platform、appId、senderId 重新添加授权。'),
 } : {})};
}

const USES_LIMIT = 30;
/** owner_config action=grant: op=add|list|remove|uses. The caller already checked config.change; this checks again
 *  that the owner himself asked, since a grant decides for him. */
export function grantAction(task: any, b: any) {
 if (!ownerSpoke(task)) throw fail('预先授权只有本人亲自发起的任务能设置', 403);
 const op = String(b.op || 'list');
 if (op === 'list') return {grants: grants().map(shown)};
 if (op === 'uses') {
  const since = new Date(Date.now() - (positive(b.days, 'days') ?? 7) * DAY_MS).toISOString();
  const rows = db.prepare(USES_SQL).all(since, USES_LIMIT) as any[];
  return {uses: rows.map(r => ({task: String(r.task_id).slice(0, 8), kind: r.status, created: r.created, ...JSON.parse(r.result || '{}')})).filter(u => !b.id || u.grant === b.id)};
 }
 if (op === 'add') {
  const g: Grant = {id: randomBytes(3).toString('hex'), ...validGrant(b), created: now()};
  setSetting(SETTING, [...grants(), g]);
  event('auth', t('Owner added standing grant “{name}” for {who} in {where} until {date} — {scope}',
   '本人新增预先授权「{name}」：{scope}；谁 {who}；在 {where}；到 {date}',
   {name:g.name, scope:g.what.join(','), who:JSON.stringify(g.who), where:g.where.join(',') || t('all spaces','任何地方'), date:g.expires.slice(0,10)}), null, task.id);
  return {ok: true, grant: shown(g)};
 }
 if (op === 'remove') {
  const all = grants();
  const left = all.filter(g => g.id !== b.id && g.name !== b.id);
  setSetting(SETTING, left);
  event('auth', t('Owner revoked standing grant {id}', '本人撤销预先授权 {id}', {id:b.id}), null, task.id);
  return {ok: true, removed: all.length - left.length};
 }
 throw fail('grant 的 op 只能是 add / list / remove / uses');
}

/** One line for the owner's daily brief: what the grants let through in the last 24 hours, or ''. */
export function grantDigest() {
 const since = new Date(Date.now() - DAY_MS).toISOString();
 const rows = db.prepare(`SELECT o.result FROM operations o LEFT JOIN tasks t ON t.id=o.task_id
  WHERE o.tool LIKE 'grant:%' AND o.created>=? AND coalesce(json_extract(t.origin,'$.test'),0)=0`).all(since) as any[];
 if (!rows.length) return '';
 const byName = new Map<string, number>();
 for (const r of rows) {
  const name = JSON.parse(r.result || '{}').name || '?';
  byName.set(name, (byName.get(name) || 0) + 1);
 }
 const locale=localeForUser('owner');
 const parts = [...byName].map(([name, n]) => `${name}×${n}`).join(locale==='en'?', ':'，');
 return translate(locale,'Standing grants used {count} times in the last 24 hours: {parts} (details: owner_config action=grant op=uses)',
  '预先授权最近 24 小时放行 {count} 次：{parts}（明细 owner_config action=grant op=uses）',{count:rows.length,parts});
}
