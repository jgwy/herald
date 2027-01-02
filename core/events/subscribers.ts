// Upper-layer domain event subscribers: extension task-state dispatch and owner alert routing.
// Registered explicitly at startup (core/main.ts) and idempotently available for tests.
import {randomBytes} from 'node:crypto';
import {spaceOwnerDestination} from '../conversation/owner-destination.ts';
import {noticeTaskTitle,taskLink} from '../conversation/decision-notice.ts';
import {db} from '../db/connection.ts';
import {now} from '../db/crypto.ts';
import {shouldThrottleBlockedAlert} from '../db/events.ts';
import {wakeOutbox} from '../db/outbox-wake.ts';
import {getSetting} from '../db/settings.ts';
import {emitTaskEvent} from '../extension-hooks.ts';
import {extensions} from '../extension-loader.ts';
import type {TaskEvent} from '../extension-types.ts';
import {systemMessage} from '../i18n/errors.ts';
import {localeForOrigin, localeForTask, translate, withLocale} from '../i18n/server.ts';
import {AGENT} from '../profile.mjs';
import {teamContext} from '../team/context.ts';
import {domainEvents, type OwnerAlertPayload, type TaskStatePayload} from './bus.ts';

// A task may speak a different language from the owner receiving its alert.
const headlines = [
 ['A task is waiting for your answer.', '任务有问题等待你回答'],
 ['Task needs attention.', '任务需要处理'],
 ['Task completed.', '任务已完成'],
 ['Harness exited. Task record retained.', '执行器退出，任务记录已保留'],
] as const;

function queueNotice(task: string, origin: Record<string, unknown>, message: string, title: string) {
 const locale = localeForOrigin(origin);
 const pair = headlines.find(([en, zh]) => message === en || message === zh);
 const headline = pair ? translate(locale, pair[0], pair[1]) : withLocale(locale, () => systemMessage(message));
 const body = [translate(locale, '{AGENT}: {headline}', '{AGENT}：{headline}', {AGENT,headline}),
  title,taskLink(task)].filter(Boolean).join('\n');
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,kind) VALUES(?,?,?,?,?,?)')
  .run(randomBytes(16).toString('hex'), task, JSON.stringify(origin), body, now(), 'notice');
 wakeOutbox();
 domainEvents.emit('taskNotice', {taskId: task, origin, body, message, title});
}

function handleTaskState({taskId, kind, ts}: TaskStatePayload) {
 if (!extensions.some(e => e.onEvent || e.onTaskEvent)) return;
 const row = db.prepare('SELECT space_id,status,executor,mode,approved,origin,session_key,execution_role,execution_profile FROM tasks WHERE id=?').get(taskId) as any;
 if (!row || (kind !== 'task' && row.status !== (kind === 'approval' ? 'queued' : kind))) return;
 const type = row.status === 'complete' ? 'task.completed' : 'task.' + row.status;
 withLocale(localeForTask(row), () => emitTaskEvent({
  type, ts, taskId, spaceId: row.space_id, team: teamContext(row),
  data: {id: taskId, status: row.status, executor: row.executor, role: row.execution_role, profileId: row.execution_profile},
 } as TaskEvent));
}

function handleOwnerAlert({kind, message, taskId}: OwnerAlertPayload) {
 const row: any = db.prepare("SELECT space_id,title,origin,mode,attempts FROM tasks WHERE id=? AND mode!='distill'").get(taskId);
 if (!row) return;
 const o = JSON.parse(row.origin || '{}');
 if (o.cli || o.test) return;
 const fromDashboard = o.platform === 'dashboard';
 const ownChat = o.isPrivate && o.isOwner;
 if (kind === 'complete') {
  if (!fromDashboard || o.silent || o.background || o.internal) return;
  if (getSetting('preferences', {})?.dashboardCompleteNotice === false) return;
 }
 if (kind === 'blocked' && (ownChat || row.mode === 'qa') && !fromDashboard) return;
 const to = spaceOwnerDestination(row.space_id,o.platform);
 if (!to) return;
 // Duplicate reports for one attempt should not hide another task with the same error.
 if (kind === 'blocked' && shouldThrottleBlockedAlert(row.space_id,`${taskId}:${row.attempts}:${message}`)) return;
 queueNotice(taskId,to,message,noticeTaskTitle(row.title,o,localeForOrigin(to)));
}

let unsubscribers: (() => void)[] = [];

/** Idempotently wires the core domain event subscribers onto the shared DomainEventBus. */
export function initEventSubscribers(): () => void {
 if (!domainEvents.hasDefaultSubscribers()) {
  unsubscribers = [
   domainEvents.onTaskState(handleTaskState),
   domainEvents.onOwnerAlert(handleOwnerAlert),
  ];
  domainEvents.markDefaultInitialized(true);
 }
 const current = unsubscribers;
 return () => {
  if (current !== unsubscribers) return;
  for (const off of current) off();
  unsubscribers = [];
  domainEvents.markDefaultInitialized(false);
 };
}
