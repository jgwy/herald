import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { parseJson, relativeTime, taskStatus } from '../format';
import type { Question, Task } from '../types';
import { taskPermissions } from '../lib/task-view';
export { taskPermissions };
import { Badge, Button, useBusy } from './ui';
import { createTranslator } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

export interface TaskOrigin {
  platform?: string;
  userId?: string;
  isPrivate?: boolean;
  isOwner?: boolean;
  senderName?: string;
  senderId?: string;
  senderType?: string;
  implicit?: boolean;
}

export function originLabel(task: Task): string {
  const o = parseJson<TaskOrigin>(task.origin, {});
  if (!o.platform || o.platform === 'dashboard') return tr('dashboard');
  if (o.platform === 'web') return tr('webMember');
  const where = o.isPrivate ? tr('directMessage') : tr('groupChat');
  const who = o.isOwner ? tr('owner') : o.senderName || tr('member');
  return `${where} · ${who}${o.senderType === 'app' ? tr('agentSuffix') : ''}`;
}

export function TaskRow({ task, showSpace = true }: { task: Task; showSpace?: boolean }) {
  const { spaceName, openTask } = useApp();
  const status = taskStatus(task.status);
  return (
    <button type="button" className="row task-row" onClick={() => openTask(task.id)}>
      <Badge tone={status.tone} dot>{status.label}</Badge>
      <div className="row-main">
        <strong className="row-title">{task.title}</strong>
        <small className="muted">
          {showSpace && <>{spaceName(task.space_id)} · </>}
          {originLabel(task)} · {relativeTime(task.updated)}
        </small>
      </div>
      <ChevronRight size={16} className="row-chevron" />
    </button>
  );
}

export function TaskList({ tasks, showSpace = true, limit }: { tasks: Task[]; showSpace?: boolean; limit?: number }) {
  const shown = limit ? tasks.slice(0, limit) : tasks;
  return (
    <div className="rows">
      {shown.map(t => <TaskRow key={t.id} task={t} showSpace={showSpace} />)}
    </div>
  );
}

function questionText(q: Question): string {
  const body = parseJson<any>(q.body, q.body);
  if (typeof body === 'string') return body;
  return body?.question || body?.text || JSON.stringify(body, null, 2);
}

/** A question a running task is waiting on; the task resumes as soon as it is answered. */
export function QuestionCard({ question, onAnswered, inDetail }: { question: Question; onAnswered?: () => void; inDetail?: boolean }) {
  const { state, run, openTask } = useApp();
  const [answer, setAnswer] = useState('');
  const [busy, wrap] = useBusy();
  const task = state.tasks.find(t => t.id === question.task_id);
  if (state.actor && state.actor.role !== 'owner') return null;
  return (
    <div className="attention-item">
      <div className="attention-head">
        <Badge tone="warn">{tr('needsAnswer')}</Badge>
        {!inDetail && task && <button type="button" className="link" onClick={() => openTask(task.id)}>{task.title}</button>}
        <small className="muted">{relativeTime(question.created)}</small>
      </div>
      <p className="pre-wrap">{questionText(question)}</p>
      <form
        className="inline-form"
        onSubmit={e => {
          e.preventDefault();
          void wrap(async () => {
            if (await run(() => api.answerQuestion(question.id, answer), tr('answerSubmitted'))) {
              setAnswer('');
              onAnswered?.();
            }
          });
        }}
      >
        <textarea value={answer} onChange={e => setAnswer(e.target.value)} rows={2} required maxLength={10000} aria-label={tr('answerPlaceholder')} placeholder={tr('answerPlaceholder')} />
        <Button type="submit" disabled={!answer.trim()} busy={busy}>{tr('submit')}</Button>
      </form>
    </div>
  );
}

/** Approve / continue a task that is waiting on the owner. */
export function DecisionCard({ task }: { task: Task }) {
  const { state, run, openTask, spaceName } = useApp();
  const [busy, wrap] = useBusy();
  const status = taskStatus(task.status);
  const { manage, approve, resume } = taskPermissions(state.actor, task);
  return (
    <div className="attention-item">
      <div className="attention-head">
        <Badge tone={status.tone}>{status.label}</Badge>
        <button type="button" className="link" onClick={() => openTask(task.id)}>{task.title}</button>
        <small className="muted">{spaceName(task.space_id)} · {relativeTime(task.updated)}</small>
      </div>
      {task.error && <p className="muted pre-wrap clamp-3">{task.error}</p>}
      <div className="button-row">
        {(approve || resume) && <Button small busy={busy} onClick={() => wrap(() => run(() => api.taskAction(task.id, approve ? 'approve' : 'resume'), approve ? tr('approved') : tr('resumed')))}>
          {approve ? tr('approve') : tr('resumeTask')}
        </Button>}
        <Button small variant="secondary" onClick={() => openTask(task.id)}>{tr('details')}</Button>
        {manage && <Button small variant="ghost" onClick={() => { if (window.confirm(tr('confirmCancel'))) void run(() => api.taskAction(task.id, 'cancel'), tr('canceled')); }}>{tr('cancelTask')}</Button>}
      </div>
    </div>
  );
}
