// The Feishu channel's capabilities (the owner's user token and the company apps), added to the core table
// (core/access/policy.ts) when the channel's tool loads. Checked with must()/can() in tool.ts.
import {OWNER, authorizedWork, defineCapabilities, ownerAsked, ownerReleased, taskOrigin} from '../../core/sdk.ts';
defineCapabilities({
 'lark.borrowed': {who: '本人发起或批准的工作（借用另一家公司的飞书连接时）', check: t => ownerAsked(t) || authorizedWork(t) ? null
  : `这里的飞书工具借用的是另一家公司的连接，只在${OWNER}本人发起或批准的工作里可用；他人请求请用 request_work 提交给${OWNER}`},
 'lark.personalMail': {who: '本人', check: t => ownerAsked(t) ? null : `邮件、日程和审批属于${OWNER}个人资料，他人发起的请求不能读取`},
 'lark.personalMeetings': {who: '本人', check: t => ownerAsked(t) ? null : `会议、妙记和日程属于${OWNER}个人资料，他人发起的请求不能读取`},
 // The owner's own work may write through the raw API too (e.g. sharing a doc company-wide); DELETE never.
 'lark.openapi': {who: '本人；写入限本人的已授权工作，不删除', check: (t, c) => {
  const m = String(c.method || 'GET').toUpperCase();
  if (!ownerAsked(t)) return '原生 OpenAPI 只开放给本人发起的请求';
  if (m === 'DELETE') return `原生 OpenAPI 不做删除；需要删除请${OWNER}自己操作`;
  return m === 'GET' || authorizedWork(t) ? null : '原生 OpenAPI 的写入只在本人的已授权工作中执行';
 }},
 'lark.write': {who: '已授权的工作（下载除外）', check: (t, c) => authorizedWork(t) || c.download ? null : `写操作只在已授权工作中执行；他人请求请用 request_work 提交给${OWNER}`},
 'lark.highRisk': {who: '本人授权的工作', check: (t, c) => ownerReleased(t) ? null : `该操作风险等级为 ${c.risk || '未知'}，需要${OWNER}明确批准：用 send_message question=true 说明要做什么`},
 'lark.ownerPrivateChats': {who: '本人', check: t => taskOrigin(t).isOwner ? null : `群聊中的他人请求不能读取${OWNER}的私聊`},
});
