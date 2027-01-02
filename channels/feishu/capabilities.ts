// The Feishu channel's capabilities (the owner's user token and the company apps), added to the core table
// (core/access/policy.ts) when the channel's tool loads. Checked with must()/can() in tool.ts.
import {t as tr} from '../../core/sdk.ts';
import {OWNER, authorizedWork, defineCapabilities, ownerAsked, ownerAlias, ownerReleased, taskOrigin} from '../../core/sdk.ts';
defineCapabilities({
 'lark.borrowed': {get who(){return tr('Owner-requested or approved work using another workspace’s Feishu connection','本人发起或批准的工作（借用另一家公司的飞书连接时）');}, check: t => ownerAsked(t) || authorizedWork(t) ? null
  : tr(`This workspace uses another workspace’s Feishu connection. Only work requested or approved by ${OWNER} can use it. Submit other requests with request_work.`,`这里的飞书工具借用的是另一家公司的连接，只在${OWNER}本人发起或批准的工作里可用；他人请求请用 request_work 提交给${OWNER}`)},
 'lark.personalMail': {get who(){return tr('Owner','本人');}, check: t => ownerAsked(t) ? null : tr(`Only ${OWNER} can request access to personal mail, calendars and approvals.`,`邮件、日程和审批属于${OWNER}个人资料，他人发起的请求不能读取`)},
 'lark.personalMeetings': {get who(){return tr('Owner','本人');}, check: t => ownerAsked(t) ? null : tr(`Only ${OWNER} can request access to personal meetings, transcripts and calendars.`,`会议、妙记和日程属于${OWNER}个人资料，他人发起的请求不能读取`)},
 // The owner's own work may write through the raw API too (e.g. sharing a doc company-wide); DELETE never.
 'lark.openapi': {get who(){return tr('Owner only. Writes require authorization. No deletions.','本人；写入限本人的已授权工作，不删除');}, check: (t, c) => {
  const m = String(c.method || 'GET').toUpperCase();
  if (!ownerAsked(t)) return tr('Direct OpenAPI calls require a request from the owner.','原生 OpenAPI 只开放给本人发起的请求');
  if (m === 'DELETE') return tr(`Direct OpenAPI deletion is disabled. Ask ${OWNER} to delete the item.`,`原生 OpenAPI 不做删除；需要删除请${OWNER}自己操作`);
  return m === 'GET' || authorizedWork(t) ? null : tr('Direct OpenAPI writes require authorized work for the owner.','原生 OpenAPI 的写入只在本人的已授权工作中执行');
 }},
 'lark.write': {get who(){return tr('Authorized work, except downloads','已授权的工作（下载除外）');}, check: (t, c) => authorizedWork(t) || c.download ? null : tr(`Writes require authorized work. Send other requests to ${OWNER} with request_work.`,`写操作只在已授权工作中执行；他人请求请用 request_work 提交给${OWNER}`)},
 'lark.highRisk': {get who(){return tr('Authorized work, including approved and delegated requests','已授权的工作（含本人批准与成员办事）');}, check: (t, c) => authorizedWork(t) ? null : tr(`Risk level: ${c.risk||'unknown'}. Ask ${OWNER} for explicit approval with request_work.`,`该操作风险等级为 ${c.risk || '未知'}，需要${OWNER}明确批准：用 request_work 提交这项工作`)},
 'lark.ownerPrivateChats': {get who(){return tr('Owner','本人');}, check: t => taskOrigin(t).isOwner || ownerAlias(taskOrigin(t)) ? null : tr(`A group member cannot request access to ${OWNER}’s private messages.`,`群聊中的他人请求不能读取${OWNER}的私聊`)},
});
