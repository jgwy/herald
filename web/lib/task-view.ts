import type { AppState, Task, TaskCategory } from '../types';

/** Keep the task drawer consistent with the conversation when a tool delivered the result. */
export function taskResultText(result?: string | null) {
  if (!result || result.trim() === '静默') return '';
  return result.trimEnd().replace(/(?:^|\s)(?:\[静默\]|【静默】|NO_REPLY)(?:\s+(?:\[静默\]|【静默】|NO_REPLY))*$/, '').trimEnd();
}

export const NEEDS_OWNER = ['blocked', 'awaiting_approval'];
export const needsOwnerAction = (t: { status: string; mode?: string; category?: string }) =>
  NEEDS_OWNER.includes(t.status) && t.mode !== 'distill' && t.category !== 'distill' && t.category !== 'listen';

export function taskPermissions(actor: AppState['actor'], task: Task) {
  let ownWebTask = false;
  if (actor?.role === 'member' && task.origin) {
    try {
      const origin = JSON.parse(task.origin);
      ownWebTask = origin?.platform === 'web' && origin.userId === actor.userId;
    } catch { /* Historical rows can lack a structured origin. */ }
  }
  const manage = !actor || (actor.writableSpaces.includes(task.space_id) &&
    (actor.role === 'owner' || actor.role === 'admin' || ownWebTask));
  const paused = task.status === 'paused' || task.status === 'blocked';
  const pending = task.status === 'awaiting_approval' || (paused && task.approved === null);
  const approve = manage && pending && (!actor || actor.role === 'owner');
  return { manage, approve, pending, resume: manage && paused && !pending };
}

/** Cards and badges share the same rules as the action buttons in the detail drawer. */
export function taskAttention(state: Pick<AppState, 'actor' | 'tasks' | 'questions'>, space = '') {
  const { actor, tasks } = state;
  const decisions: Task[] = [];
  const waiting: Task[] = [];
  const questions = !actor || actor.role === 'owner' ? state.questions.filter(q => {
    if (q.answer !== null) return false;
    const task = tasks.find(t => t.id === q.task_id);
    if (space && task?.space_id !== space) return false;
    return !task || ((!actor || actor.writableSpaces.includes(task.space_id)) && task.mode !== 'distill');
  }) : [];
  for (const task of tasks) {
    if (space && task.space_id !== space) continue;
    if (!needsOwnerAction(task)) continue;
    const { approve, resume, pending } = taskPermissions(actor, task);
    if (approve || resume) decisions.push(task);
    else if (pending) waiting.push(task);
  }
  return { decisions, waiting, questions, count: decisions.length + questions.length };
}

export type TaskFilter = 'all' | 'active' | 'owner' | 'complete' | 'stopped';
export const KINDS: TaskCategory[] = ['task', 'notable', 'listen', 'distill', 'silent'];
const FILTERS: TaskFilter[] = ['all', 'active', 'owner', 'complete', 'stopped'];
export interface TaskView {
  filter: TaskFilter;
  kind: TaskCategory;
  space: string;
  query: string;
  history: boolean;
}

export function readTaskView(hash: string): TaskView {
  const params = new URLSearchParams(hash.split('?')[1]);
  const kind = KINDS.find(k => k === params.get('kind')) || 'task';
  const filter = FILTERS.find(f => f === params.get('filter')) || 'all';
  return { kind, filter, space: params.get('space') || '', query: (params.get('q') || '').slice(0, 150),
    history: params.get('history') === '1' };
}

/** URL state is shareable on both the list and a task deep link. */
export function taskSearch(view: TaskView): string {
  const params = new URLSearchParams();
  if (view.space) params.set('space', view.space);
  if (view.query) params.set('q', view.query);
  if (view.kind !== 'task') params.set('kind', view.kind);
  if (view.filter !== 'all') params.set('filter', view.filter);
  if (view.history) params.set('history', '1');
  return params.size ? '?' + params.toString() : '';
}
