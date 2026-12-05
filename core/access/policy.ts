// What a task may do: one table of capabilities, each with who may use it and the answer the agent gets when it may
// not. Broker routes, tools and channels ask `can(task, capability, ctx)` instead of deciding for themselves.
// Identity: who.ts. Where data may flow: disclosure.ts. Single operations the owner approves one by one: approvals.ts.
// The CLI friends' fence: guest.ts. Components that bring their own tools keep their argument checks (which flags a
// command may take) next to the tool; the "who may" part is a capability here.
import {AGENT, OWNER} from '../profile.mjs';
import {ownerSpoke, ownerApproved, ownerSeat, memberConfig} from './who.ts';
import {ownerReleased, disclosable} from './disclosure.ts';
import {friendOpOf, memberValueAllowed, memberValueLabels} from '../extensions.ts';
import {sessionContainsTest} from '../store.ts';

type Ctx = Record<string, any>;
/** A capability: who may use it (for people reading the table) and the reason it is refused for a task, or null. */
export type Capability = {who: string, check: (t: any, c: Ctx) => string | null};
/** A task's origin record (parsed; {} when unreadable). */
export const taskOrigin = (t: any): any => { try { return JSON.parse(t.origin || '{}'); } catch { return {}; } };
const origin = taskOrigin;
/** Work the owner (or his standing grant) approved: writes are allowed. */
export const authorizedWork = (t: any) => t.mode === 'work' && !!t.approved;
/** The owner himself asked (his message, his dashboard). */
export const ownerAsked = (t: any) => { const o = origin(t); return !!(o.isOwner || o.platform === 'dashboard'); };

/** owner_config parts a main-company member may use: values only (settings, a friend's daily count, and what extensions mark). */
export const valueOnly = (b: any) => b?.action === 'settings' || memberValueAllowed(b)
 || (b?.action === 'friend' && (String(b.op) === 'daily' || !!friendOpOf(String(b.op))?.memberValue));
/** The same parts as words for prompts and refusals: "action=settings、limits 的数值、friend op=gpus/daily". */
export function memberValueText() {
 const ext = memberValueLabels();
 return ['action=settings', ...ext.actions, `friend op=${[...ext.friendOps, 'daily'].join('/')}`].join('、');
}
/** owner_config parts a request the owner approved may use: read, check, try and propose an extension. Putting one in
 *  still waits for his yes to the exact files (requireApproval), as for his own tasks. */
export const EXTENSION_PROPOSE = ['list', 'source', 'api', 'check', 'try', 'logs', 'install', 'tool_list'];
export const proposesExtension = (b: any) => b?.action === 'extension' && EXTENSION_PROPOSE.includes(String(b.op || 'list'));

/** capability → the reason it is refused for this task (string), or null when allowed. */
export const CAPABILITIES: Record<string, Capability> = {
 // ---- Herald's own settings (owner_config)
 'config.change': {who: '本人；主公司成员只能改数值；本人批准过的请求能提交扩展', check: (t, c) => ownerSpoke(t) || (ownerApproved(t) && proposesExtension(c.body)) || (memberConfig(t) && valueOnly(c.body)) ? null
  : memberConfig(t) ? `主公司成员只能改设置数值（${memberValueText()}）；规则、批准、账号、凭据只有${OWNER}本人能改`
  : ownerApproved(t) && c.body?.action === 'extension' ? `${OWNER}批准过的请求只能用 extension 的 ${EXTENSION_PROPOSE.join(' / ')}；其余由他本人发起`
  : `只有${OWNER}本人发起的任务能修改 ${AGENT} 的设置；别人转述的不算`},
 // ---- messages and wakes
 'message.send': {who: '除知识整理轮以外的任务', check: t => t.mode === 'distill' ? '整理知识轮不发消息' : null},
 'message.otherChat': {who: '本人授权的工作', check: t => ownerReleased(t) ? null : '只有本人授权的工作可以向其他群发消息'},
 'message.disclose': {who: '目标聊天的受众能看到本任务读过的全部资料，或本人授权的工作', check: (t, c) => ownerSeat(c.target) || ownerReleased(t) || disclosable(t, c.target) ? null
  : '本任务读过该群受众以外的资料（其他公司或私人信息），不能发到这个群；可以发给本人（to=owner）'},
 'wake.schedule': {who: '工作任务', check: t => t.mode === 'work' ? null : '只读问答不能安排后续唤醒；请对方提交工作请求'},
 'usage.read': {who: '本人、全局群、看板、私人场景', check: t => { const o = origin(t); return o.isOwner || o.globalGroup || o.platform === 'dashboard' || t.space_id === 'private' ? null : '用量统计只在本人发起或主公司群中提供'; }},
 // ---- knowledge library
 // Q&A too: a correction given in a question round has to reach the library before the session rotates.
 'knowledge.write': {who: '工作、问答和知识整理轮（旁听和测试除外）', check: t => !['work', 'distill', 'qa'].includes(t.mode) || origin(t).implicit ? '旁听轮不直接改知识库；要点写到 /session/notes.md，会话结束后会自动整理进知识库'
  : origin(t).test || (t.mode === 'distill' && sessionContainsTest(t.session_key)) ? '此会话含功能测试，测试内容不写进知识库' : null},
 'knowledge.delete': {who: '知识整理轮或本人授权的工作', check: t => t.mode === 'distill' || ownerReleased(t) ? null : '只有整理知识轮或本人授权的工作可以删除页面'},
 // ---- writes through tools (extension tools, git, GitLab, GitHub, Feishu)
 // Members' work where the owner turned it on (delegated) writes like work he approved: pushes,
 // GitHub/GitLab writes, dev servers. What is risky one by one (merges, default branches, deletions, paid compute,
 // contest submissions) still waits for his yes in approvals.ts or the extension's own check.
 'tool.write': {who: '已授权的工作，含本人开启的成员办事', check: t => authorizedWork(t) ? null : `写操作只在已授权工作中执行；用 request_work 提交给${OWNER}`},
};

/** Adds a channel's or an extension's own capabilities to the table (e.g. channels/feishu/capabilities.ts); a name
 *  already taken is an error, so nobody can loosen an existing rule by redefining it. */
export function defineCapabilities(defs: Record<string, Capability>) {
 const from = definingFor;
 for (const name of Object.keys(defs)) {
  const old: any = CAPABILITIES[name];
  if (old && !(from && old.from === from)) throw new Error('权限名已存在：' + name);
 }
 for (const [name, def] of Object.entries(defs)) CAPABILITIES[name] = Object.assign(def, from ? {from} : {});
}
// Rows an extension defines while it is being loaded are recorded under its name: reloading it (a self-installed
// extension swapped in a running service) may define them again, and unloading it removes them. Nobody else can.
let definingFor = '';
/** Set by the extension loader around an extension's import. */
export function capabilitiesOwner(name: string) { definingFor = name; }
/** Drops the rows an extension defined (when it is unloaded). */
export function dropCapabilitiesOf(owner: string) { for (const [name, c] of Object.entries(CAPABILITIES) as [string, any][]) if (c.from === owner) delete CAPABILITIES[name]; }
/** Why `task` may not use `capability` (the text the agent gets), or null when it may. */
export function can(task: any, capability: string, ctx: Ctx = {}): string | null {
 const c = CAPABILITIES[capability]; if (!c) throw new Error('未知权限：' + capability);
 return c.check(task, ctx);
}
/** Throws a 403 with the reason when the task may not use the capability. */
export function must(task: any, capability: string, ctx: Ctx = {}) {
 const why = can(task, capability, ctx); if (why) throw Object.assign(new Error(why), {statusCode: 403});
}
