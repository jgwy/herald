import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { parseJson, relativeTime, taskStatus } from '../format';
import type { Question, Task } from '../types';
import { Badge, Button, useBusy } from './ui';

export interface TaskOrigin {
  platform?: string;
  isPrivate?: boolean;
  isOwner?: boolean;
  senderName?: string;
  senderId?: string;
  senderType?: string;
  implicit?: boolean;
}

export function originLabel(task: Task): string {
  const o = parseJson<TaskOrigin>(task.origin, {});
  if (!o.platform || o.platform === 'dashboard') return '看板';
  const where = o.isPrivate ? '私聊' : '群聊';
  const who = o.isOwner ? '本人' : o.senderName || '成员';
  return `${where} · ${who}${o.senderType === 'app' ? '（agent）' : ''}`;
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
export function QuestionCard({ question }: { question: Question }) {
  const { state, run, openTask } = useApp();
  const [answer, setAnswer] = useState('');
  const [busy, wrap] = useBusy();
  const task = state.tasks.find(t => t.id === question.task_id);
  return (
    <div className="attention-item">
      <div className="attention-head">
        <Badge tone="warn">等你回答</Badge>
        {task && <button type="button" className="link" onClick={() => openTask(task.id)}>{task.title}</button>}
        <small className="muted">{relativeTime(question.created)}</small>
      </div>
      <p className="pre-wrap">{questionText(question)}</p>
      <form
        className="inline-form"
        onSubmit={e => {
          e.preventDefault();
          void wrap(async () => {
            if (await run(() => api.answerQuestion(question.id, answer), '回答已提交')) setAnswer('');
          });
        }}
      >
        <textarea value={answer} onChange={e => setAnswer(e.target.value)} rows={2} required placeholder="输入回答" />
        <Button type="submit" busy={busy}>提交</Button>
      </form>
    </div>
  );
}

/** Approve / continue a task that is waiting on the owner. */
export function DecisionCard({ task }: { task: Task }) {
  const { run, openTask, spaceName } = useApp();
  const [busy, wrap] = useBusy();
  const status = taskStatus(task.status);
  const approve = task.status === 'awaiting_approval';
  return (
    <div className="attention-item">
      <div className="attention-head">
        <Badge tone={status.tone}>{status.label}</Badge>
        <button type="button" className="link" onClick={() => openTask(task.id)}>{task.title}</button>
        <small className="muted">{spaceName(task.space_id)} · {relativeTime(task.updated)}</small>
      </div>
      {task.error && <p className="muted pre-wrap clamp-3">{task.error}</p>}
      <div className="button-row">
        <Button small busy={busy} onClick={() => wrap(() => run(() => api.taskAction(task.id, approve ? 'approve' : 'resume'), approve ? '已批准' : '任务已继续'))}>
          {approve ? '批准执行' : '继续任务'}
        </Button>
        <Button small variant="secondary" onClick={() => openTask(task.id)}>查看详情</Button>
        <Button small variant="ghost" onClick={() => { if (window.confirm('取消这项任务？取消后不能继续。')) void run(() => api.taskAction(task.id, 'cancel'), '任务已取消'); }}>取消任务</Button>
      </div>
    </div>
  );
}
