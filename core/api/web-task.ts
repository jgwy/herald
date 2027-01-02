// Both dashboard entry points share the same admission and private approval notice.
// Never forward the full Web prompt or image references to an external channel.
import type {Actor} from '../auth/guard.ts';
import {announceRequest} from '../broker/inbox.ts';
import {ownerConfig} from '../broker/context.ts';
import {IS_TEAM} from '../profile.mjs';
import {teamPolicy} from '../team/policy.ts';
import {db, event} from '../store.ts';
import {taskCreate} from '../tasks/scheduler.ts';
import {defaultLocale, getLocale, localeForUser, translate} from '../i18n/server.ts';

export function awaitingApproval(id: string) {
 return db.prepare('SELECT status FROM tasks WHERE id=?').get(id)?.status === 'awaiting_approval';
}

export async function createDashboardTask(actor: Actor, space: string, title: string, prompt: string,
 mode: string, context: Record<string, unknown> = {}, sessionKey?: string) {
 // A shared turn is always scoped to its team. Even the owner's own contribution
 // must not attach the owner's private workspace, providers or personal skills.
 const shared = context.sharedThread === true;
 const owner = actor.isOwner && !shared;
 const delegated = !owner && (actor.isOwner || teamPolicy(space).web === 'delegated');
 const origin = {
  ...context, ...(shared ? {} : {locale:getLocale()}), platform: owner ? 'dashboard' : 'web', userId:actor.userId, isOwner:owner,
  ...(shared ? {ownerSubmitted:actor.isOwner, isPrivate:false, ownerDM:false, configSpace:space} : {}),
  ...(delegated ? {delegated:true} : {}),
  ...(IS_TEAM && !owner && !shared ? {memberWorkspace:true} : {}),
 };
 const admitted = owner || delegated;
 const id = await taskCreate(space, title, prompt, mode, origin, admitted, sessionKey);
 if (!admitted) {
  let locale = defaultLocale;
  try {
   locale = localeForUser('owner');
   const who = actor.displayName.replace(/\s+/g,' ').slice(0,80);
   const action = mode === 'qa' ? translate(locale,'Read-only question','申请只读问答')
    : translate(locale,'Request to run a task','申请执行工作');
   const note = context.webThread
    ? translate(locale,' (web chat, message visible only in task details)','（网页对话，正文仅在任务详情中显示）')
    : ' · ' + title.replace(/\s+/g,' ').slice(0,80);
   announceRequest(id, who, translate(locale,'Web · ','网页 · ') + space, action + note, ownerConfig({platform: 'web', configSpace: space}, space));
  } catch {
   // The request is already durable. A failing channel must not trigger a duplicate submission.
   event('error', translate(locale, 'The web request was saved, but the direct message could not be delivered.', '网页申请已保存，私聊通知暂时无法送达。'), space, id);
  }
 }
 return id;
}
