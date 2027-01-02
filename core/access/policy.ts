import {t as text} from '../i18n/context.ts';
import {hostAction} from '../host-actions.ts';
import {teamContext} from '../team/context.ts';
import {authorizedWork, requestSource, sourceOf, taskOrigin} from './authority.ts';
export {authorizedWork, taskOrigin} from './authority.ts';
// What a task may do: one table of capabilities, each with who may use it and the answer the agent gets when it may
// not. Broker routes, tools and channels ask `can(task, capability, ctx)` instead of deciding for themselves.
// Identity: who.ts. Where data may flow: disclosure.ts. Single operations the owner approves one by one: approvals.ts.
// The CLI members' fence: guest.ts. Components that bring their own tools keep their argument checks (which flags a
// command may take) next to the tool; the "who may" part is a capability here.
import {AGENT, OWNER} from '../profile.mjs';
import {ownerSpoke, ownerApproved, ownerSeat, memberConfig, taskAudience} from './who.ts';
import {ownerReleased, disclosable} from './disclosure.ts';
import {extensions, cliUserOpOf, memberValueAllowed, memberValueLabels, ownerActionOf, pluginAuthorize} from '../extensions.ts';
import {getSetting, sessionContainsTest} from '../store.ts';
import {actorForUserId} from '../auth/actor.ts';

import {CAPABILITIES, type Capability} from './capabilities.ts';
export {CAPABILITIES, defineCapabilities, type Capability} from './capabilities.ts';
type Ctx = Record<string, any>;
const origin = taskOrigin;
/** People the owner treats as himself in chat (setting ownerAliases: [{platform, appId?, senderId}]): their requests
 *  count as his own for personal-data gates. */
export function ownerAlias(o: any): boolean {
 if (!o || o.requestedFromListen || sourceOf(o) === 'overheard') return false;
 const list = getSetting('ownerAliases', []);
 return Array.isArray(list) && list.some((x: any) => x && x.senderId && x.senderId === (o.senderId || o.openId) && (!x.platform || x.platform === o.platform) && (!x.appId || x.appId === o.appId));
}
/** The owner himself asked (his message, his dashboard, or someone he treats as himself). */
let knowledgeMaintenance = false;
export function enableKnowledgeMaintenance() { knowledgeMaintenance = true; }
const mayMaintain = (t: any) => knowledgeMaintenance && !origin(t).test && !sessionContainsTest(t.session_key);

export const ownerAsked = (t: any) => { const o = origin(t); return ownerSpoke(t) || (t.mode !== 'distill' && requestSource(t) === 'chat' && ownerAlias(o)); };

/** owner_config parts a primary workspace member may use: values only (settings, a CLI member's daily limit, and what extensions mark). */
export const valueOnly = (b: any) => (b?.action === 'settings' && !['ownerAliases', 'ownerDirectGithub', 'executor.main', 'executor.order', 'preferences.dashboardCompleteNotice'].includes(String(b?.key || ''))) || memberValueAllowed(b)
 || (b?.action === 'friend' && (String(b.op) === 'daily' || cliUserOpOf(String(b.op))?.memberValue === true));
/** Format member-editable settings for prompts and access errors. */
export function memberValueText() {
 const ext = memberValueLabels();
 return ['action=settings', ...ext.actions, `friend op=${[...ext.cliUserOps, 'daily'].join('/')}`].join(text(', ', '、'));
}
export const SECRET_APPROVED_OPS = ['define', 'list', 'save'];
/** A form change that drops a field also deletes its stored value. */
export function approvedSecretAction(b: any): boolean {
 const op = String(b?.op || 'list');
 return SECRET_APPROVED_OPS.includes(op) && !(op === 'define' && Array.isArray(b.drop) && b.drop.length);
}
export const ownerApprovedConfig = (b: any) => b?.action === 'secret'
 ? approvedSecretAction(b)
 : !!hostAction(b?.action)?.approvedOps?.includes(String(b?.op || 'list')) || !!ownerActionOf(String(b?.action || ''));

/** capability → the reason it is refused for this task (string), or null when allowed. */
const builtins: Record<string, Capability> = {
 // ---- Herald's own settings (owner_config)
 'config.change': {
  get who() { return text('The owner. Members of the primary workspace can change values only. Approved requests can use designated operations, manage credentials (define, list, save) and use extension owner actions.', '本人；主工作区成员只能改数值；本人批准过的请求能使用指定操作/管理凭据(define,list,save)/调扩展本人动作'); },
  check: (t, c) => !authorizedWork(t) ? '只有已授权工作可以修改设置' : ownerSpoke(t) || (ownerApproved(t) && ownerApprovedConfig(c.body)) || (memberConfig(t) && valueOnly(c.body)) ? null
  : memberConfig(t) ? `主工作区成员只能改设置数值（${memberValueText()}）；规则、批准、账号、凭据只有${OWNER}本人能改`
  : ownerApproved(t) && c.body?.action === 'secret' ? `${OWNER}批准过的请求只能用 secret 的 ${SECRET_APPROVED_OPS.join(' / ')}；删除仍由他本人发起`
  : `只有${OWNER}本人发起的任务能修改 ${AGENT} 的设置；别人转述的不算`},
 // ---- messages and wakes
 'message.send': {
  get who() { return text('All tasks except knowledge distillation', '除知识整理轮以外的任务'); },
  check: t => t.mode === 'distill' ? '整理知识轮不发消息' : null},
 'message.otherChat': {
  get who() { return text('Work authorized by the owner', '本人授权的工作'); },
  check: t => ownerReleased(t) ? null : '只有本人授权的工作可以向其他群发消息'},
 'message.disclose': {
  get who() { return text('Recipients with access to everything the task read, or work authorized by the owner', '目标聊天的受众能看到本任务读过的全部资料，或本人授权的工作'); },
  check: (t, c) => ownerSeat(c.target) || ownerReleased(t) || disclosable(t, c.target) ? null
  : '本任务读过该群受众以外的资料（其他公司或私人信息），不能发到这个群；可以发给本人（to=owner）'},
 'wake.schedule': {
  get who() { return text('Work tasks', '工作任务'); },
  check: t => authorizedWork(t) ? null : '只读问答不能安排后续唤醒；请对方提交工作请求'},
 'usage.read': {
  get who() { return text('The owner, global groups, the dashboard and private spaces', '本人、全局群、看板、私人场景'); },
  check: t => { const o = origin(t); return requestSource(t) !== 'overheard' && (ownerSpoke(t) || o.globalGroup || (t.space_id === 'private' && o.platform !== 'web')) ? null : '用量统计只在本人发起或主工作区群中提供'; }},
 // ---- knowledge library
 // Q&A too: a correction given in a question round has to reach the library before the session rotates.
 'knowledge.write': {
  get who() { return text('Work, questions and knowledge distillation, excluding listening and tests', '工作、问答和知识整理轮（旁听和测试除外）'); },
  check: t => t.mode === 'distill' && !knowledgeMaintenance ? text('Knowledge maintenance is unavailable.', '未启用知识维护。')
  : !['work', 'distill', 'qa'].includes(t.mode) || requestSource(t) === 'overheard' ? text('Listening turns cannot edit the knowledge library.', '旁听轮不能直接修改知识库。')
  : origin(t).test || (t.mode === 'distill' && sessionContainsTest(t.session_key)) ? '此会话含功能测试，测试内容不写进知识库' : null},
 'knowledge.delete': {
  get who() { return text('Knowledge distillation or work authorized by the owner', '知识整理轮或本人授权的工作'); },
  check: t => (t.mode === 'distill' ? mayMaintain(t) : ownerReleased(t) && !origin(t).test) ? null : text('Knowledge deletion is not authorized.', '无权删除知识页。')},
 // ---- writes through tools (extension tools, git, GitLab, GitHub, Feishu)
 // Members' work where the owner turned it on (delegated) writes like work he approved: pushes,
 // GitHub/GitLab writes, dev servers. What is risky one by one (merges, default branches, deletions, billable services,
 // contest submissions) still waits for his yes in approvals.ts or the extension's own check.
 'tool.write': {
  get who() { return text('Authorized work, including routine tasks requested directly by members', '已授权的工作（含成员直接发起的日常工作）'); },
  check: t => authorizedWork(t) ? null : `写操作只在已授权工作中执行；用 request_work 提交给${OWNER}`},
};

Object.assign(CAPABILITIES, builtins);
/** Why `task` may not use `capability` (the text the agent gets), or null when it may. */
export function can(task: any, capability: string, ctx: Ctx = {}): string | null {
 const c = CAPABILITIES[capability]; if (!c) throw new Error('未知权限：' + capability);
 const denied = c.check(task, ctx);
 if (denied || !extensions.some(e => e.authorize)) return denied;
 const o = taskOrigin(task);
 const role = taskAudience(task);
 const user = o.platform === 'web' ? o.userId : o.teamUserId;
 const actor = user ? actorForUserId(user) : {
  userId: o.userId || o.cliUser || o.senderId || (role === 'owner' ? 'owner' : ''),
  displayName: o.senderName || '', role, isOwner: role === 'owner',
  spaces: task.space_id ? [task.space_id] : [],
 };
 // The request body may contain credentials. Authorizers see only routing metadata.
 const resource = {
  team: teamContext(task), spaceId: task.space_id, taskId: task.id, mode: task.mode, tool: ctx.tool,
  action: ctx.body?.action, operation: ctx.body?.op, targetSpace: ctx.target?.configSpace,
 };
 return !actor || pluginAuthorize(actor, capability, resource) === false ? '扩展授权策略拒绝了此操作' : null;
}
/** Throws a 403 with the reason when the task may not use the capability. */
export function must(task: any, capability: string, ctx: Ctx = {}) {
 const why = can(task, capability, ctx); if (why) throw Object.assign(new Error(why), {statusCode: 403});
}
