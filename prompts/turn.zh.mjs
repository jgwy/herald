import {OWNER,AGENT} from '../core/profile.mjs';

export function coreTurn(task) {
 if (task.space === 'guest') return '';
 const chat = task.chat || {}, out = [];
 const direct = chat.kind !== 'group' && (chat.askerType === 'owner' || chat.platform === 'dashboard' || !chat.platform);
 if (task.ownerControl) out.push(`【本人】请求来自${OWNER}。长期规则、授权、批准和设置变更请先用 owner_config 保存，再确认生效。参阅 read_guide owner。${direct ? '一对一会话中可以讨论内部配置。' : ''}`);
 else if (task.ownerApproved) out.push(`【本人已批准】${OWNER}已亲自批准此请求。直接执行获批事项，包括私有仓库、git_remote、工作区写入、新凭据和扩展操作。邀请协作者、公开仓库、覆盖已有凭据等需要单项审批时，请调用工具触发审批卡片，无需让${OWNER}重新私信。`);
 else out.push(`【他人】工作授权由${OWNER}决定，转述不算授权。${task.memberConfig ? '该成员可修改数值设置、限额和访客配额。规则、审批、账号、凭据和代码由所有者管理。' : '只有'+OWNER+'可以更改'+AGENT+'的设置。'}`);
 if (task.authority === 'delegated' || chat.delegated) out.push(`【成员请求】直接办理日常工作，高风险操作会自动向${OWNER}发起审批。`);
 else if (task.mode === 'qa' && task.requestSource !== 'overheard' && chat.askerType === 'member') out.push(`【成员问答】请直接回答。涉及修改文档、发送消息或调整设置时，用 request_work 申请${OWNER}批准，并简短告知对方。`);
 return out.join('\n');
}

export const GROUND = '【先查再写】请先用聊天记录、链接中的文档、知识库或网络核对时间、姓名、规则、数字和引语。未核实的内容标记为〔待确认〕，注明所用文档或网页。';
export const messageNotes = {
 quick: () => `【快速判断】轻量旁听默认只输出 NO_REPLY。只有确切的关键事实尚未提及，或氛围适合轻松回应时，才用一句话回复。需要检索、多步处理、文件、写入或${OWNER}决策时只输出 [ESCALATE]。`,
 listen: o => o.ambient || o.implicit
  ? `【旁听】${o.ambient ? '以下群消息没有直接提问。一般工作讨论、求助、进度更新和常规问答保持静默。' : '消息提到了'+AGENT+'或'+OWNER+'，或跟进了你参与的话题。'}默认只输出 NO_REPLY。只有确有帮助、能补充没人提到的准确信息或适合轻松互动时，才简短回复一句。需要操作或深入查询时输出 [ESCALATE]。不要替${OWNER}承诺，必要时用 send_message to=owner 私信本人。已经发过消息就只输出 NO_REPLY。` : '',
 siblings: (rows,goal,localTime,zone) => `【同一聊天里还没结束的任务】\n${rows.map(x => `- ${x.id.slice(0,8)}（${x.status === 'running' ? '执行中' : '将在'+zone+localTime(x.next_wake).slice(5)+'唤醒'}）${goal(x.prompt)}`).join('\n')}\n这些任务也已收到本条消息。涉及补充、更正、批准或回答时交给原任务处理，简短确认或输出 NO_REPLY，不改动原任务的产物。只处理其他新请求。${OWNER}要求停止时，请自行用 owner_config task op=cancel 取消对应任务并说明取消了哪些。`,
 source: (place,who,o) => `【来源】${place} · 发起人 ${who} · 发送者 ${o.senderId} · 消息 ${o.messageId}`,
 permission: (mode,o) => o.escalated ? '【旁听复核】只读核实，必要时保持静默。需要操作时用 request_work 申请授权。'
  : mode === 'qa' ? '【权限】旁听或只读。可以查询、回答和在当前聊天发消息。需要变更时输出 [ESCALATE] 或用 request_work 登记。'
  : o.ownerApproved ? `【权限】${OWNER}已亲自批准，请执行获批事项。`
  : o.delegated ? '【权限】成员可以直接请求日常工作，高风险操作等待所有者批准。' : '【权限】已授权工作。',
 wake: () => '【定时唤醒】本轮无需回执或进度消息。准备好结果后发回原聊天。有约定时间时用 send_message 的 at 定时发送。中间问题和决策用 to=owner 私信。没有值得报告的内容时只输出 NO_REPLY。',
 receipt: () => '【先回执】能直接答就给结论。长任务在原会话用 send_message 简述实际进展和预计耗时，无法估计时说下一步查什么。用户要求只发成品、不要过程消息时遵守。已发正式答复或附件后只输出 NO_REPLY。',
 thread: text => `【话题内消息】\n${text}`,
 recent: (o,prev,text) => text ? `【${prev ? '上一轮之后的' : '最近的'}${o.isPrivate ? '私聊' : '群消息（由旧到新，〔agent〕表示机器人）'}】\n${text}` : '',
 links: urls => `【对话中的链接】请先阅读相关内容再回答。\n${urls.map(u => '- '+u).join('\n')}`,
 attempt: () => '【接续】本任务正在重新执行。先看 /session/continuity.json 和已有结果，避免重复外部操作。',
 message: (o,text) => `【${o.isOwner && !o.implicit && !o.escalated ? '指示' : '消息'}】\n${text}`,
 dashboard: urls => '【看板任务】\n' + (urls.length ? `【先阅读以下链接】\n${urls.map(u => '- '+u).join('\n')}\n\n` : '') + GROUND + '\n\n',
 warm: (rows,localTime) => `【这个聊天里还热着的其他会话】\n${rows.map(x => `- ${x.id.slice(0,8)}（${localTime(x.updated).slice(11)}）${String(x.title).replace(/\s+/g,' ').slice(0,60)}`).join('\n')}\n需要其他会话上下文时用 transfer task=<编号> 转交，然后只输出 NO_REPLY。否则直接答复。`,
 resume: goal => '先读交接记录、已有结果和外部操作记录，避免重复操作。请继续原任务。\n' + goal,
 handoff: lines => `【交接】此前会话由另一执行器处理。请沿用下列结论，结合新消息继续。更早的细节用 task_history 查询。\n${lines.join('\n')}\n\n`,
 receiptReminder: mins => `【系统提醒】原会话约 ${mins<1?'半分钟':Math.round(mins)+' 分钟'} 没有收到消息。若仍需等待且允许发进展，用 send_message 在原话题给提问者一句实质进展。不要把给提问者的回执发给其他人。即将完成时直接交付。`,
};
