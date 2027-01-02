import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { canWrite, useApp } from '../context';
import {
  CATEGORY, CHECKPOINT_KIND, OUTBOX_KIND, OUTBOX_STATUS, formatTime, parseJson, taskStatus, tokens,
} from '../format';
import { useAsync } from '../hooks';
import { taskResultText } from '../lib/task-view';
import type { Task } from '../types';
import { FileBrowser } from './FileBrowser';
import { Section } from './Section';
import { loadedExtensions } from '../extensions';
import { originLabel, QuestionCard, taskPermissions } from './TaskRow';
import { Badge, Button, Dialog, ErrorNote, Facts, Loading, useBusy } from './ui';
import { createTranslator, getLocale } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

function TaskNumber({ id }: { id: string }) {
  const [label, setLabel] = useState<'copyId' | 'copied' | 'manualCopy'>('copyId');
  return (
    <span className="row wrap">
      <code>{id}</code>
      <button className="link" type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setLabel('copied');
        } catch { setLabel('manualCopy'); }
      }}>{tr(label)}</button>
    </span>
  );
}

/** Right-hand drawer with everything about one task. Heavy parts load only when expanded. */
export function TaskDetail({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { state, spaceName } = useApp();
  const answers = useRef<HTMLDivElement>(null);
  const listed = state.tasks.find(t => t.id === taskId);
  // Full record (with the original prompt); also covers tasks older than the state list.
  const pending = state.questions.filter(q => q.task_id === taskId).map(q => q.id).join(',');
  const full = useAsync(() => api.task(taskId), [taskId, listed?.updated, pending]);
  const task = full.data;
  if (full.error || task?.id !== taskId) {
    return (
      <Dialog title={tr('task')} onClose={onClose} side>
        {full.loading ? <Loading /> : (
          <>
            <ErrorNote>{full.error || tr('taskMissing')}</ErrorNote>
            <Button small onClick={full.reload}>{tr('retry')}</Button>
          </>
        )}
      </Dialog>
    );
  }
  const status = taskStatus(task.status);
  const usage = parseJson<any>(task.usage, null);
  const taint = parseJson<string[]>(task.taint, []);
  const facts: [string, ReactNode][] = [
    [tr('taskId'), <TaskNumber id={task.id} />],
    [tr('space'), spaceName(task.space_id)],
    [tr('source'), originLabel(task)],
    [tr('mode'), task.mode === 'qa' ? tr('readOnly') : task.mode === 'work' ? tr('authorizedWork') : task.mode === 'distill' ? CATEGORY.distill.label : task.mode],
    [tr('created'), formatTime(task.created)],
    [tr('updated'), formatTime(task.updated)],
  ];
  if (task.next_wake) facts.push([tr('nextWake'), formatTime(task.next_wake)]);
  if (task.executor) facts.push([tr('executor'), task.executor]);
  if (usage?.contextTokens) facts.push([tr('context'), `${tokens(usage.contextTokens)} · ${usage.turns === 1 ? tr('oneTurn') : tr('turns', { count: usage.turns || '—' })}`]);
  if (taint.length) {
    facts.push([tr('readSources'), taint.map(x => (x === 'owner-im' ? tr('ownerDM') : spaceName(x))).join(getLocale() === 'en' ? ', ' : '、')]);
  }

  return (
    <Dialog title={task.title} onClose={onClose} side
      hasDraft={() => Array.from(answers.current?.querySelectorAll('textarea') || []).some(el => el.value.trim())}>
      <div className="detail-status">
        <Badge tone={status.tone} dot>{status.label}</Badge>
        <TaskActions task={task} onDone={full.reload} />
      </div>
      <Facts items={facts} />
      {(!state.actor || state.actor.role === 'owner') && canWrite(state, task.space_id) &&
        task.questions?.some(q => q.answer === null) && (
          <div className="attention" ref={answers}>
            {task.questions.filter(q => q.answer === null).map(q => (
              <QuestionCard key={q.id} question={q} inDetail onAnswered={full.reload} />
            ))}
          </div>
        )}
      {task.error && <ErrorNote>{task.error}</ErrorNote>}
      <h3 className="section-title">{tr('result')}</h3>
      <pre className="result">
        {taskResultText(task.result) || tr(task.status === 'complete' ? 'silent' : task.status === 'cancelled' ? 'canceled' : 'waitingResult')}
      </pre>
      {full.data?.prompt && (
        <Section title={tr('instructions')}>
          <pre className="result">{full.data.prompt}</pre>
        </Section>
      )}
      {(!state.actor || state.actor.role === 'owner') && (
        <Section title={tr('activity')}>
          <Timeline task={task} />
        </Section>
      )}
      {loadedExtensions(state).map(([name, web]) => web.task ? <web.task key={name} taskId={task.id} /> : null)}
      <Section title={tr('spaceFiles')}>
        <FileBrowser space={task.space_id} />
      </Section>
    </Dialog>
  );
}

// onDone reloads the full record: a task older than the state list would otherwise keep showing its old status.
function TaskActions({ task, onDone }: { task: Task; onDone: () => void }) {
  const { run, state } = useApp();
  const [busy, wrap] = useBusy();
  const { manage, approve, resume } = taskPermissions(state.actor, task);
  if (!manage) return null;
  const act = (action: 'pause' | 'cancel' | 'approve' | 'resume', msg: string) => {
    if (action === 'cancel' && !window.confirm(tr('confirmCancel'))) return;
    void wrap(async () => { await run(() => api.taskAction(task.id, action), msg); onDone(); });
  };
  return (
    <div className="button-row">
      {approve && <Button small busy={busy} onClick={() => act('approve', tr('approved'))}>{tr('approve')}</Button>}
      {resume && <Button small busy={busy} onClick={() => act('resume', tr('resumed'))}>{tr('resume')}</Button>}
      {['queued', 'scheduled', 'running'].includes(task.status) && (
        <Button small variant="secondary" busy={busy} onClick={() => act('pause', tr('paused'))}>{tr('pause')}</Button>
      )}
      {!['complete', 'cancelled'].includes(task.status) && (
        <Button small variant="ghost" busy={busy} onClick={() => act('cancel', tr('canceled'))}>{tr('cancel')}</Button>
      )}
    </div>
  );
}


function operationStatus(status: string) {
  switch (status) {
    case 'pending': return tr('operationPending');
    case 'awaiting_approval': return tr('operationApproval');
    case 'done': return tr('completed');
    case 'failed': return tr('operationFailed');
    case 'unknown': return tr('operationUnknown');
    default: return status;
  }
}

function Timeline({ task }: { task: Task }) {
  // Reloads when the task changes status or is updated.
  const { data, error, loading, reload } = useAsync(() => api.taskTimeline(task.id), [task.id, task.status, task.updated]);
  // Steps are recorded without touching the task row, so a running task's timeline is refreshed on a timer.
  useEffect(() => {
    if (task.status !== 'running') return;
    const t = window.setInterval(reload, 5000);
    return () => window.clearInterval(t);
  }, [task.status, task.id, reload]);
  if (error) return <><ErrorNote>{error}</ErrorNote><Button small onClick={reload}>{tr('retry')}</Button></>;
  if (!data) return loading ? <Loading /> : null;
  return (
    <>
      {data.outbox.length > 0 && (
        <>
          <h4>{tr('outbound')}</h4>
          <ol className="timeline">
            {data.outbox.map(o => (
              <li key={o.id}>
                <p className="pre-wrap">{o.body}</p>
                <small className="muted">
                  {OUTBOX_KIND[o.kind] || o.kind} · {OUTBOX_STATUS[o.status] || o.status}
                  {o.error ? ` · ${o.error}` : ''} · {formatTime(o.sent || o.created)}
                </small>
              </li>
            ))}
          </ol>
        </>
      )}
      {data.operations.length > 0 && (
        <>
          <h4>{tr('operations')}</h4>
          <ol className="timeline">
            {data.operations.map(o => (
              <li key={o.id}>
                <p>{o.tool}</p>
                <small className="muted">{operationStatus(o.status)} · {formatTime(o.created)}</small>
              </li>
            ))}
          </ol>
        </>
      )}
      <h4>{tr('steps')}</h4>
      {data.checkpoints.length ? (
        <ol className="timeline">
          {data.checkpoints.map(c => (
            <li key={c.id}>
              <p className="mono clamp-6">{c.text}</p>
              <small className="muted">{CHECKPOINT_KIND[c.kind] || c.kind} · {c.executor} · {formatTime(c.created)}</small>
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted small">{tr('noSteps')}</p>
      )}
    </>
  );
}

