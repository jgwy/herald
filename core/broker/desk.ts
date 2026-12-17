// The owner's desk in chat: everything the dashboard lets him do with tasks, done by talking to Herald.
// Callers have already checked that the owner himself started this task (ownerSpoke).
// pending lists every item waiting on him; task/answer/friend act on one of them.
// Entry points: ownerInbox, announceQuestion, answerQuestion, changedBy, ownerDesk (owner_config actions pending / task /
// answer / friend / op / grant / settings / wakes / executor).
import {db, event, now, credential, getSetting, listSpaces} from '../store.ts';
import {decide, enqueue, ownerDestination} from '../conversation/collab.ts';
import {kick, spaceInit, stopTask, taskCreate} from '../tasks/scheduler.ts';
import {setCliAccountStatus} from '../tasks/cli-account.ts';
import {harnessOf, harnessOrder, harnessSettings, harnessView, mainHarness, setHarnessOrder, findHarness, routes, addRoute, removeRoute} from '../harness.ts';
import {setSetting, collabSettings} from '../store.ts';
import {saveCollabSettings} from '../conversation/collab.ts';
import {pendingApprovals, decideApproval} from '../access/approvals.ts';
import {grantAction, grantRequest} from '../access/grants.ts';
import {ownerOverview, isSupervisor} from '../access/index.ts';
import {botChannels, channelOf} from '../channel.ts';
import {ownerConfig} from './context.ts';
import {findCliAccount} from '../access/who.ts';
import {longWakeStatus} from '../tasks/longwake.ts';
import {AGENT, TZ_LABEL, OWNER} from '../profile.mjs';
import {CORE_FRIEND_OPS, extensionSettings, friendFields, friendOpList, friendOpOf} from '../extensions.ts';
import {extensionAction} from './install.ts';
import {secretAction} from './secrets.ts';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const origin = (t: any) => { try { return JSON.parse(t?.origin || '{}'); } catch { return {}; } };
const short = (s: any, n: number) => {
 const t = String(s ?? '').replace(/\s+/g, ' ').trim();
 return t.length > n ? t.slice(0, n) + '…' : t;
};

/** A company bot that can message the owner directly (Channel.ownerDM), other than the supervisor. */
function companyBot(b?: {space: string, kind: string, config: any} | null) {
 if (!b?.config?.enabled || !b.config.ownerId || b.space === 'private') return null;
 if (isSupervisor(b.space, b.kind, b.config.appId) || !channelOf(b.kind)?.ownerDM) return null;
 return b;
}

/** Where anything for the owner goes. About one company's work (`company`: that company's bot, e.g. ownerConfig(origin)):
 *  that company's own bot, in a direct message — the owner has one account per tenant, and that company's links and
 *  documents only open there. Otherwise, or when that bot can't message him: his private chat with the
 *  main company's (supervisor) bot; failing that, the given bot. */
export function ownerInbox(company?: {space: string, kind: string, config: any} | null) {
 const own = companyBot(company);
 if (own) return ownerDestination(own.space, own.kind, own.config);
 const s = getSetting('supervisor'), c = s && credential(s.spaceId, s.kind);
 if (c?.enabled) return ownerDestination(s.spaceId, s.kind, c);
 return company ? ownerDestination(company.space, company.kind, company.config) : null;
}

/** The owner's inbox for things about one task: its company's bot where it can message him. */
export function ownerInboxFor(task: any) {
 return ownerInbox(task ? ownerConfig(origin(task)) : null);
}

/** The owner's inbox through a named company's bot (send_message via=…): a space id or the scene's name. */
export function ownerInboxVia(via: string) {
 const want = String(via || '').trim();
 if (!want) return null;
 const space = listSpaces().find(s => s.id === want || s.name === want || s.name.includes(want))?.id || want;
 for (const kind of botChannels()) {
  const own = companyBot({space, kind, config: credential(space, kind)});
  if (own) return ownerDestination(own.space, own.kind, own.config);
 }
 const s = getSetting('supervisor');
 if (s?.spaceId === space) return ownerInbox();
 return null;
}

/** A task's blocking question (herald-tool question) also goes to the owner's chat; replying to it answers it. */
export function announceQuestion(task: any, questionId: string, body: any) {
 const to = ownerInboxFor(task);
 const text = typeof body === 'string' ? body : String(body?.question || body?.text || JSON.stringify(body));
 const instructions = origin(task).test ? `问题编号 ${questionId}，可在任务详情中作答。` : '直接回复本条即可，任务会拿到你的回答接着做。';
 enqueue(
  to,
  `${AGENT} 在等你回答（任务「${short(task.title, 40)}」，${task.space_id}）：\n${text.slice(0, 2500)}\n\n${instructions}`,
  {taskId: task.id, kind: 'ask', ref: questionId},
 );
}

/** A work request waiting for approval goes to the owner's chat; replying 批准/拒绝 to it decides it (inbound.ts). */
export function announceRequest(taskId: string, who: string, where: string, text: string, fallback?: {space: string, kind: string, config: any} | null) {
 const to = ownerInbox(fallback);
 if (!to) return;
 const body = `${who} 在「${where}」请求：\n${text.slice(0, 1500)}\n\n回复本条「批准」或「拒绝」。任务 ${taskId.slice(0, 8)}`;
 enqueue(to, body, {taskId, kind: 'approval', ref: taskId});
}

/** A work request one of the owner's standing grants covers starts at once instead of waiting for him (grants.ts);
 *  returns the grant's name, or '' when none covers it (then announce it as before). */
export async function startGranted(taskId: string, space: string) {
 const g = grantRequest(taskId);
 if (!g) return '';
 event('approval', `按预先授权「${g.name}」直接批准了请求`, space, taskId);
 await spaceInit(space);
 return g.name;
}

// Requests nobody decides are closed after two days (a word to the asker only in a private chat), so none waits
// unseen. Timed from the first notice, so a request that never had one
// (made before notices existed) is left alone rather than closed on its requester out of the blue.
// 12-17: no reminder ("不每天提醒"), and void after two days like operation approvals (access/approvals.ts).
const REQUEST_EXPIRE_MS = 48 * 3600e3;
const WAITING_REQUESTS_SQL = "SELECT t.*,MIN(o.created) first_notice,COUNT(o.id) notices FROM tasks t JOIN outbox o ON o.task_id=t.id AND o.kind='approval' "
 + "WHERE t.status='awaiting_approval' GROUP BY t.id";
export function sweepRequests() {
 const rows = db.prepare(WAITING_REQUESTS_SQL).all() as any[];
 for (const t of rows) {
  const age = Date.now() - Date.parse(t.first_notice);
  if (age >= REQUEST_EXPIRE_MS) expireRequest(t);
 }
}
function expireRequest(t: any) {
 db.prepare("UPDATE tasks SET status='cancelled',error=?,updated=? WHERE id=? AND status='awaiting_approval'").run('两天内没有得到批准，已自动关闭', now(), t.id);
 event('task', '请求两天内没有得到批准，已自动关闭', t.space_id, t.id);
 const o = origin(t);
 // A word to the asker only in a private chat: in a group it reads as the owner turning them down in public (12-13,
 // a company group).
 if (!o.chatId || o.test || o.isOwner || !o.isPrivate) return;
 enqueue(o, `这项请求暂时没有处理，已关闭：「${short(t.title, 40)}」。还需要的话请再说一声。`, {taskId: null, kind: 'notice'});
}

export function answerQuestion(id: string, answer: string) {
 const q: any = db.prepare('SELECT * FROM questions WHERE id LIKE ?').get(id + '%');
 if (!q) throw fail('没有这个问题', 404);
 if (q.answer !== null) throw fail('这个问题已经回答过了', 409);
 db.prepare('UPDATE questions SET answer=? WHERE id=?').run(answer.slice(0, 10000), q.id);
 event('answer', '本人已回复任务问题', null, q.task_id);
 return q;
}

const findTask = (id: string, statuses: string[]) => {
 if (String(id || '').length < 6) throw fail('任务 id 至少 6 位前缀');
 const placeholders = statuses.map(() => '?').join(',');
 const rows = db.prepare(`SELECT * FROM tasks WHERE id LIKE ? AND status IN (${placeholders})`).all(id + '%', ...statuses) as any[];
 if (!rows.length) throw fail('没有处于可操作状态的这个任务', 404);
 if (rows.length > 1) throw fail('前缀对应多个任务，请多给几位', 409);
 return rows[0];
};

// Same transitions as the dashboard buttons.
const OPS: Record<string, string[]> = {
 approve: ['awaiting_approval'], reject: ['awaiting_approval'],
 pause: ['queued', 'scheduled', 'running', 'blocked', 'awaiting_approval'],
 cancel: ['queued', 'scheduled', 'running', 'blocked', 'awaiting_approval', 'paused'],
 resume: ['blocked', 'paused', 'awaiting_approval'],
};

const PENDING_LIST_LIMIT = 40;
const OPEN_QUESTIONS_SQL = 'SELECT q.id,q.body,q.created,t.title,t.space_id FROM questions q LEFT JOIN tasks t ON t.id=q.task_id WHERE q.answer IS NULL ORDER BY q.created';
const PENDING_HINT = '单项操作（如合并 PR）：action=op id approve=true|false；批准/拒绝请求：action=task op=approve|reject id；暂停/取消/继续：op=pause|cancel|resume；回答问题：action=answer id answer；朋友命令行账号：action=friend op=approve|revoke id。时间是 UTC';
const WAKES_HOW = '30 分钟以后的唤醒由 Cryochamber（长期唤醒舱）负责，更近的由内置调度器负责；舱没按时叫醒的，内置调度器 10 分钟后补上';
const EXECUTOR_NOTE = '已经开始的任务（包括定时唤醒、暂停后继续的）留在原来的执行器，保持会话连贯；新任务用顺序里第一个可用的执行器，它不可用时依次由后面的接手';
const RECENT_EXECUTOR_MS = 7 * 86400e3;

/** Who changed a value, for the event log: the owner, or the main-company member whose task it is (runtime sets configBy). */
export const changedBy = (w: any) => w?.task?.configBy ? `成员 ${w.task.configBy} ` : '本人';

// Who a waiting request came from: a CLI friend, the sender, or the surface it came in on.
function requester(t: any) {
 const x = origin(t);
 return x.cliName ? `朋友 ${x.cliName}` : x.senderName || (x.platform === 'dashboard' ? '看板' : x.platform || '');
}

function tasksIn(statusList: string) {
 const sql = `SELECT id,space_id,title,prompt,error,origin,created,updated FROM tasks WHERE status IN (${statusList}) ORDER BY created DESC LIMIT ${PENDING_LIST_LIMIT}`;
 return db.prepare(sql).all() as any[];
}

// Everything waiting on the owner: approvals, stuck tasks, open questions, friend sign-ups, single operations.
function pendingList() {
 return {
  approvals: tasksIn("'awaiting_approval'").map(t => ({
   id: t.id.slice(0, 8), space: t.space_id, from: requester(t), title: t.title, request: short(t.prompt, 400), created: t.created,
  })),
  stuck: tasksIn("'blocked','paused'").map(t => ({
   id: t.id.slice(0, 8), space: t.space_id, title: t.title, error: short(t.error, 300), updated: t.updated,
  })),
  questions: (db.prepare(OPEN_QUESTIONS_SQL).all() as any[])
   .map(q => ({id: q.id.slice(0, 8), space: q.space_id, task: q.title, question: short(q.body, 600), created: q.created})),
  friends: db.prepare("SELECT id,name,created FROM cli_users WHERE status='pending' ORDER BY created").all(),
  operations: pendingApprovals().map(a => ({id: a.id, tool: a.tool, what: short(a.summary, 400), task: a.title, created: a.created})),
  hint: PENDING_HINT,
 };
}

async function taskAction(b: any) {
 const op = String(b.op || '');
 if (!OPS[op]) throw fail('op 只能是 approve / reject / pause / cancel / resume');
 const t = findTask(String(b.id || b.taskId || ''), OPS[op]);
 if (op === 'approve' || op === 'reject') decide(t, op === 'approve');
 else if (op === 'pause' || op === 'cancel') {
  db.prepare('UPDATE tasks SET status=?,updated=? WHERE id=?').run(op === 'pause' ? 'paused' : 'cancelled', now(), t.id);
  await stopTask(t.id);
  event('task', op === 'pause' ? '本人在对话里暂停了任务' : '本人在对话里取消了任务', t.space_id, t.id);
 } else {
  db.prepare("UPDATE tasks SET status='queued',approved=?,error='',updated=? WHERE id=?").run(now(), now(), t.id);
  event('task', '本人在对话里让任务继续', t.space_id, t.id);
  kick();
 }
 return {ok: true, task: t.id.slice(0, 8), title: t.title, op};
}

const MAX_FRIEND_DAILY = 500;
const FRIEND_COLUMNS = ['id', 'name', 'role', 'status', 'daily', 'note', 'created'];
/** Friends with the core columns and the ones extensions add (friendFields). */
const friendsSql = () => `SELECT ${[...FRIEND_COLUMNS, ...friendFields()].join(',')} FROM cli_users WHERE role!='owner' ORDER BY created`;

async function friendAction(w: any, b: any) {
 const op = String(b.op || 'list');
 if (op === 'list') return db.prepare(friendsSql()).all();
 const u = findCliAccount(String(b.id || ''));
 if (u.role === 'owner') throw fail('请选择朋友账号（用 op=list 看 id）', 400);
 if (op === 'approve' || op === 'revoke') {
  await setCliAccountStatus(u.id, op === 'approve' ? 'active' : 'revoked');
  event('auth', `本人在对话里${op === 'approve' ? '批准' : '停用'}了命令行用户 ${u.name}（${u.id}）`);
  return {
   ok: true, id: u.id, name: u.name, status: op === 'approve' ? 'active' : 'revoked',
   next: op === 'approve' ? '对方再运行一次 herald login 即可' : undefined,
  };
 }
 if (op === 'role') {
  const r = String(b.role || '');
  if (!['friend', 'visitor'].includes(r)) throw fail('role 只能是 friend（朋友：大部分功能）或 visitor（访客：只能提问）');
  db.prepare('UPDATE cli_users SET role=? WHERE id=?').run(r, u.id);
  event('auth', `本人在对话里把 ${u.name} 设为 ${r}`);
  return {ok: true, id: u.id, name: u.name, role: r};
 }
 if (op === 'daily') {
  const n = Math.max(1, Math.min(MAX_FRIEND_DAILY, Math.floor(Number(b.daily)) || 0));
  if (!n) throw fail('daily 要是 1–500');
  db.prepare('UPDATE cli_users SET daily=? WHERE id=?').run(n, u.id);
  event('auth', `${changedBy(w)}在对话里把 ${u.name} 的每日请求数设为 ${n}`);
  return {ok: true, id: u.id, daily: n};
 }
 if (op === 'rename') {
  const name = String(b.name || '').trim().slice(0, 40);
  if (!name) throw fail('name 不能为空');
  db.prepare('UPDATE cli_users SET name=? WHERE id=?').run(name, u.id);
  event('auth', `${changedBy(w)}在对话里把命令行用户 ${u.name} 改名为 ${name}`);
  return {ok: true, id: u.id, name};
 }
 // The same person on chat (cli_links): sender = their open id there, platform and app default to this conversation's.
 if (op === 'link') {
  const o = JSON.parse(w.task.origin || '{}');
  const platform = String(b.platform || o.platform || ''), app = String(b.app || o.appId || ''), sender = String(b.sender || '');
  if (!platform || !app || !sender) throw fail('link 需要 sender（对方在聊天里的 open_id），以及 platform、app（默认本聊天所在应用）');
  db.prepare('INSERT INTO cli_links(platform,app_id,sender_id,user_id,created) VALUES(?,?,?,?,?) ON CONFLICT(platform,app_id,sender_id) DO UPDATE SET user_id=excluded.user_id').run(platform, app, sender, u.id, now());
  event('auth', `${changedBy(w)}在对话里把 ${platform} 用户 ${sender} 绑定为命令行用户 ${u.name}`);
  return {ok: true, id: u.id, name: u.name, linked: {platform, app, sender}};
 }
 const extra = friendOpOf(op);
 if (extra) return extra.run(w, b, u);
 throw fail(`op 只能是 ${[...CORE_FRIEND_OPS, ...friendOpList().map(o => o.name)].join(' / ')}`);
}

// A harness the owner names must exist and be ready to run tasks.
function readyHarness(id: string) {
 const h = harnessOf(id);
 if (!h) throw fail(`没有这个执行器：${id}（可选 ${harnessOrder().join(' / ')}）`);
 if (!h.ready().ok) throw fail(`${h.label} 还不能用：${h.ready().reason || '未配置'}`, 409);
 return id;
}

// The owner's choice of harness for one piece of work: `use` with `task` pins one task ('this' = the current request,
// handed over as a fresh task on that harness; another id takes effect at its next run), with `route` it becomes a
// standing assignment for a matter (chat / topic / words), `unroute` removes one.
const PINNABLE = ['queued', 'scheduled', 'running', 'paused', 'blocked', 'awaiting_approval'];
async function assignAction(w: any, b: any) {
 if (b.unroute !== undefined) {
  removeRoute(String(b.unroute));
  event('config', `${changedBy(w)}删除了执行器路由 ${b.unroute}`);
  return {ok: true, routes: routes()};
 }
 const use = findHarness(String(b.use || ''));
 if (!use) throw fail(`没有这个执行器：${b.use}（可选 ${harnessOrder().join(' / ')}）`);
 const label = harnessOf(use)!.label, o = origin(w.task);
 if (b.route) {
  const r = typeof b.route === 'object' ? b.route : {name: String(b.route)};
  const words = Array.isArray(r.words) ? r.words : r.words ? String(r.words).split(/[,，、\s]+/) : [];
  const route = addRoute({name: String(r.name || ''), use, words, source: r.source ? String(r.source) : undefined,
   chat: r.chat === 'this' ? o.chatId : r.chat ? String(r.chat) : undefined,
   thread: r.thread === 'this' ? o.threadId : r.thread ? String(r.thread) : undefined,
   roles: Array.isArray(r.roles) ? r.roles.map(String) as any : r.roles ? String(r.roles).split(/[,，、\s]+/).filter(Boolean) as any : undefined});
  event('config', `${changedBy(w)}设定：「${route.name}」的任务以后交给 ${label}`);
  return {ok: true, route, routes: routes(), note: `新任务和这件事已有任务的下一轮起都由 ${label} 执行；${label} 不可用时仍由后面的执行器临时接手`};
 }
 const id = String(b.task || '');
 if (id === 'this' || (id.length >= 6 && w.task.id.startsWith(id))) {
  if (w.task.executor === use) return {ok: true, note: `这一轮已经是 ${label} 在执行，直接做就行`};
  const t = w.task, next = await taskCreate(t.space_id, t.title, `【${OWNER}指定由 ${label} 执行这条，执行者就是你，照请求做完并回复】\n\n` + t.prompt,
   t.mode, {...o, executor: use}, true, t.session_key || null);
  db.prepare("UPDATE tasks SET origin=json_set(origin,'$.handedTo',?) WHERE id=?").run(next, t.id);
  event('progress', `本人指定由 ${label} 执行，已转交（新任务 ${next.slice(0, 8)}）`, t.space_id, t.id);
  kick();
  return {ok: true, handedTo: next.slice(0, 8), note: `已转交给 ${label}，它会接着完成并回复。你这一轮不要再做这件事，也不要回复对方：最终答复只写「[静默]」`};
 }
 const t = findTask(id, PINNABLE);
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.executor',?),updated=? WHERE id=?").run(use, now(), t.id);
 event('progress', `本人指定这个任务由 ${label} 执行`, t.space_id, t.id);
 kick();
 return {ok: true, task: t.id.slice(0, 8), title: t.title,
  note: t.status === 'running' ? `正在 ${harnessOf(t.executor)?.label || t.executor} 上跑的这一轮不打断，下一轮（唤醒、继续）起由 ${label} 执行` : `下一轮起由 ${label} 执行`};
}

// Who runs tasks: the first ready harness in the order runs new tasks, the next ones take over in turn (usage limit,
// model-service failure, safeguard refusal). main moves one to the front, fallback puts one right after it, order sets all.
function executorAction(w: any, b: any) {
 if (Array.isArray(b.order)) {
  setHarnessOrder(b.order.map(String));
  event('config', `${changedBy(w)}在对话里把执行器顺序设为 ${harnessOrder().join(' → ')}`);
 }
 if (b.main !== undefined) {
  const m = readyHarness(String(b.main));
  setHarnessOrder([m, ...harnessOrder().filter(x => x !== m)]);
  event('config', `${changedBy(w)}在对话里把主执行器切换为 ${m}（新任务生效；已开始的任务留在原执行器）`);
 }
 if (b.fallback !== undefined) {
  const f = readyHarness(String(b.fallback)), rest = harnessOrder().filter(x => x !== f);
  const m = rest.find(x => x === mainHarness()) || rest[0];
  setHarnessOrder([m, f, ...rest.filter(x => x !== m)]);
  event('config', `${changedBy(w)}在对话里把接手执行器设为 ${f}`);
 }
 return {
  main: mainHarness(), order: harnessOrder(), routes: routes(), note: EXECUTOR_NOTE,
  harnesses: harnessView().map(h => ({
   id: h.id, label: h.label, ready: h.ready, reason: h.reason, down: h.down, limitedUntil: h.limitedUntil, models: h.models, ...h.status,
  })),
  recent7d: db.prepare("SELECT executor,COUNT(*) n FROM tasks WHERE created>=? GROUP BY executor")
   .all(new Date(Date.now() - RECENT_EXECUTOR_MS).toISOString()),
 };
}

export async function ownerDesk(w: any, b: any) {
 if (b.action === 'pending') {
  // Lists span every company and friend: only in his own seat (core/access ownerSeat: his DM, not a colleague's), the
  // dashboard or his CLI.
  if (!ownerOverview(w.task)) throw fail('待办清单涉及各公司和朋友的请求，只在本人私聊或本人在主公司群里问时列出', 403);
  return pendingList();
 }
 if (b.action === 'task') return await taskAction(b);
 if (b.action === 'answer') {
  const answer = String(b.answer || '').trim();
  if (!answer) throw fail('answer 为空');
  const q = answerQuestion(String(b.id || ''), answer);
  return {ok: true, question: q.id.slice(0, 8)};
 }
 if (b.action === 'friend') return friendAction(w, b);
 if (b.action === 'op') {
  // One sensitive operation a task asked to do (GitHub merge, commit to a default branch…): the owner's yes or no.
  if (!b.id) return {pending: pendingApprovals().map(a => ({id: a.id, tool: a.tool, what: a.summary, task: a.title, created: a.created}))};
  // A model never approves its own operation, and an extension install is approved only by the owner's own reply in chat
  // (inbound.ts): the gate would otherwise be a call the requesting task can make itself.
  const row: any = db.prepare('SELECT task_id,tool FROM op_approvals WHERE id=?').get(String(b.id).trim().toLowerCase());
  const yes = b.approve !== false && b.approve !== 'false';
  if (row && yes && (row.task_id === w.task.id || row.tool === 'extension.install')) {
   throw fail(`这项操作要${OWNER}本人在私聊里回复「批准 ${String(b.id)}」，不能由任务代批`, 403);
  }
  return decideApproval(String(b.id), b.approve !== false && b.approve !== 'false', b.note);
 }
 if (b.action === 'grant') return grantAction(w.task, b);
 if (b.action === 'settings') return settingsAction(b, changedBy(w));
 if (b.action === 'wakes') return {...longWakeStatus(), how: WAKES_HOW};
 if (b.action === 'secret') return secretAction(w, b);
 if (b.action === 'extension') return await extensionAction(w, b);
 if (b.action === 'executor') return b.use !== undefined || b.unroute !== undefined ? await assignAction(w, b) : executorAction(w, b);
 throw fail('未知操作');
}

// ---------------------------------------------------------------------------------------------
// Settings the owner may change by talking to Herald (action=settings). Each entry: what it is, how to validate a
// new value, and how to read and write it. Credentials, connections, isolation and the hard safety rules (deletions,
// approval of paid or modifying work requested by others, disclosure between companies) are deliberately not here.
// ---------------------------------------------------------------------------------------------
type Setting = {desc: string, check: (v: any) => any, get: () => any, set: (v: any) => void};
const int = (lo: number, hi: number) => (v: any) => {
 const n = Number(v);
 if (!Number.isInteger(n) || n < lo || n > hi) throw fail(`要是 ${lo}–${hi} 的整数`);
 return n;
};
const oneOf = (...xs: string[]) => (v: any) => {
 if (!xs.includes(String(v))) throw fail(`只能是 ${xs.join(' / ')}`);
 return String(v);
};
const bool = (v: any) => {
 if (v === true || v === 'true' || v === '开' || v === 'on') return true;
 if (v === false || v === 'false' || v === '关' || v === 'off') return false;
 throw fail('要是 true 或 false');
};
const collab = (k: string, desc: string, check: (v: any) => any): [string, Setting] => [
 `collab.${k}`,
 {desc, check, get: () => (collabSettings() as any)[k], set: v => saveCollabSettings({[k]: v})},
];
const effort = oneOf('low', 'medium', 'high', 'xhigh', 'max');
// A Feishu emoji code (GLANCE, OK, THUMBSUP…).
const emojiCode = (v: any) => {
 if (!/^[A-Za-z_]{2,40}$/.test(String(v))) throw fail('飞书表情代码，如 GLANCE、OK、THUMBSUP');
 return String(v);
};
const aliasList = (v: any) => {
 const a = Array.isArray(v) ? v : String(v).split(/[,，、\s]+/);
 const x = a.map(String).map(s => s.trim()).filter(Boolean);
 if (!x.length || x.length > 20) throw fail('1–20 个称呼');
 return x;
};
const briefTime = (v: any) => {
 if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw fail('格式 HH:MM');
 return String(v);
};
const mainExecutor = (v: any) => {
 const id = String(v);
 if (!harnessOf(id)) throw fail(`只能是 ${harnessOrder().join(' / ')}`);
 if (!harnessOf(id)!.ready().ok) throw fail(`${harnessOf(id)!.label} 还不能用`);
 return id;
};
const executorOrder = (v: any) => {
 const a = (Array.isArray(v) ? v : String(v).split(/[,，\s→>]+/)).map(String).filter(Boolean);
 if (!a.length || a.some(x => !harnessOf(x))) throw fail(`列表里只能有 ${harnessOrder().join(' / ')}`);
 return a;
};
const SETTINGS: Record<string, Setting> = Object.fromEntries([
 collab('qaEffort', '问答（只读）任务的思考强度', effort),
 collab('workEffort', '工作任务的思考强度', effort),
 collab('maxParallel', '同时运行的任务数上限', int(1, 6)),
 collab('maxOutputTokens', '单次答复的最大输出 token', int(1000, 32000)),
 collab('botRepliesPerHour', '每个群每小时最多回复其他机器人几次（一次运行花费每满 2 美元多算一次）', int(0, 60)),
 collab('contextMessages', '每条消息带上的最近聊天条数', int(5, 80)),
 collab('rotateTokens', '会话上下文超过多少 token 就换新会话（保留交接）', int(40000, 900000)),
 collab('pollSeconds', '群消息巡检间隔（秒）', int(30, 1800)),
 collab('compactMinutes', '会话闲置多少分钟后整理知识并压缩（0 关闭）', int(0, 58)),
 collab('compactMinTokens', '会话至少多少 token 才压缩', int(5000, 500000)),
 collab('episodeMinutes', '同一话题的连续消息合并的时间窗（分钟）', int(1, 1440)),
 collab('implicitReplies', '没被 @ 时是否也可以接话（旁听）', bool),
 collab('ambientMinutes', `没人提到 ${AGENT} 时，同一个群至少隔几分钟合并旁听一次（0 关闭）`, int(0, 240)),
 collab('ambientDailyMax', '每个群每天最多合并旁听几次', int(0, 200)),
 collab('ackEmoji', '接手任务时点的表情（飞书表情代码）', emojiCode),
 collab('okEmoji', '对「收到/好的」这类确认点的表情（飞书表情代码）', emojiCode),
 collab('socialEmoji', '对问候、感谢、夸奖点的表情（飞书表情代码）', emojiCode),
 collab('aliases', `群里哪些称呼算在叫 ${AGENT}（列表）`, aliasList),
 ['preferences.briefTime', {
  desc: `每日简报时间（${TZ_LABEL} HH:MM）`, check: briefTime,
  get: () => getSetting('preferences', {})?.briefTime, set: v => setSetting('preferences', {...getSetting('preferences', {}), briefTime: v}),
 }],
 ['executor.main', {
  desc: '主执行器：新任务由谁执行（执行器顺序里的第一个）；已开始的任务留在原执行器', check: mainExecutor,
  get: () => mainHarness(), set: v => setHarnessOrder([v, ...harnessOrder().filter(x => x !== v)]),
 }],
 ['executor.order', {
  desc: '执行器顺序：第一个可用的执行新任务，它不可用（额度用完、模型服务故障、误拦）时依次由后面的接手（列表）', check: executorOrder,
  get: () => harnessOrder(), set: v => setHarnessOrder(v),
 }],
] as [string, Setting][]);

const SETTINGS_ALSO = '朋友账号（action=friend）、执行器（action=executor）、规则（rule_add）、成员授权（member_work）有各自的操作；凭据、连接和安全底线（不删东西、他人付费或修改要批准、跨公司保密）不能通过对话修改';

function settingsAction(b: any, by = '本人') {
 // Extensions add their own keys (extensions.ts); a core key is never replaced.
 // Extension budget keys sit after the brief time, the others at the end (the order settings were always listed in).
 const ext = Object.entries({...harnessSettings(), ...extensionSettings()}).filter(([k]) => !SETTINGS[k]);
 const core = Object.entries(SETTINGS), at = core.findIndex(([k]) => k === 'preferences.briefTime') + 1;
 const settings: Record<string, Setting> = Object.fromEntries([
  ...core.slice(0, at),
  ...ext.filter(([k]) => k.startsWith('budgets.')),
  ...core.slice(at),
  ...ext.filter(([k]) => !k.startsWith('budgets.')),
 ]);
 const all = () => Object.fromEntries(Object.entries(settings).map(([k, s]) => [k, {value: s.get(), desc: s.desc}]));
 if (!b.key) return {settings: all(), also: SETTINGS_ALSO};
 const key = String(b.key), s = settings[key];
 if (!s) throw fail(`没有这个设置：${key}。可改的有：${Object.keys(settings).join('、')}`, 404);
 if (b.value === undefined) return {key, value: s.get(), desc: s.desc};
 const before = s.get(), value = s.check(b.value);
 s.set(value);
 event('config', `${by}在对话里修改设置 ${key}：${JSON.stringify(before)} → ${JSON.stringify(value)}`);
 return {ok: true, key, before, after: s.get()};
}
