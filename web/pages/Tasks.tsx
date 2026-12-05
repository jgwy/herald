import { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { useApp } from '../context';
import { ACTIVE, CATEGORY, NEEDS_OWNER, formatTime } from '../format';
import type { Task } from '../types';
import { DecisionCard, QuestionCard, TaskList } from '../components/TaskRow';
import { Button, Card, Empty, Tabs } from '../components/ui';
import { PageHeader } from './PageHeader';

type Filter = 'all' | 'active' | 'owner' | 'complete' | 'stopped';
type Kind = 'task' | 'notable' | 'listen' | 'distill' | 'silent';
const KINDS: Kind[] = ['task', 'notable', 'listen', 'distill', 'silent'];
const kindOf = (t: Task): Kind => (t.category as Kind) || 'task';

// Background kinds read best as a digest by day (the deployment's time zone) rather than one long list.
function ByDay({ tasks, showSpace }: { tasks: Task[]; showSpace: boolean }) {
  const days = new Map<string, Task[]>();
  for (const t of tasks) { const d = formatTime(t.created).slice(0, 5); days.set(d, [...(days.get(d) || []), t]); }
  return (
    <>
      {[...days].map(([d, list]) => (
        <div key={d} className="day-group">
          <div className="day-head">{d} · {list.length} 条</div>
          <TaskList tasks={list} showSpace={showSpace} />
        </div>
      ))}
    </>
  );
}

const MATCH: Record<Filter, (status: string) => boolean> = {
  all: () => true,
  active: s => ACTIVE.includes(s),
  owner: s => NEEDS_OWNER.includes(s),
  complete: s => s === 'complete',
  stopped: s => s === 'paused' || s === 'cancelled',
};

export function Tasks() {
  const { state, spaces, newTask } = useApp();
  const [filter, setFilter] = useState<Filter>('all');
  const [kind, setKind] = useState<Kind>('task');
  // A scene's 全部任务 link opens this page already filtered to that scene (#/tasks?space=<id>).
  const [space, setSpace] = useState(() => new URLSearchParams(window.location.hash.split('?')[1] || '').get('space') || '');
  const [query, setQuery] = useState('');

  const spaceTasks = useMemo(() => state.tasks.filter(t => !space || t.space_id === space), [state.tasks, space]);
  const inSpace = spaceTasks.filter(t => kindOf(t) === kind);
  const kindCount = (k: Kind) => spaceTasks.filter(t => kindOf(t) === k).length;
  const count = (f: Filter) => inSpace.filter(t => MATCH[f](t.status)).length;
  const q = query.trim().toLowerCase();
  const shown = inSpace.filter(t => MATCH[filter](t.status) && (!q || t.title.toLowerCase().includes(q)));
  const decisions = state.tasks.filter(t => NEEDS_OWNER.includes(t.status));

  return (
    <>
      <PageHeader
        title="任务"
        subtitle="按类别整理：任务、重要信息、旁听、知识整理、静默，每类最近 150 项（每个场景至少最近 30 项）。点击查看结果、执行记录和产物。"
        actions={<Button onClick={() => newTask(space || undefined)}><Plus size={15} />新建任务</Button>}
      />

      {(state.questions.length > 0 || decisions.length > 0) && (
        <Card title="等你处理">
          <div className="attention">
            {state.questions.map(question => <QuestionCard key={question.id} question={question} />)}
            {decisions.map(t => <DecisionCard key={t.id} task={t} />)}
          </div>
        </Card>
      )}

      <Card>
        <div className="toolbar">
          <Tabs value={kind} onChange={setKind} options={KINDS.map(k => ({ value: k, label: CATEGORY[k].label, count: k === 'task' || k === 'notable' ? kindCount(k) : undefined }))} />
        </div>
        <p className="hint">{CATEGORY[kind].hint}{kind !== 'task' && kind !== 'notable' ? ` 共 ${kindCount(kind)} 条。` : ''}</p>
        <div className="toolbar">
          <Tabs
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'active', label: '进行中', count: count('active') },
              { value: 'owner', label: '待处理', count: count('owner') },
              { value: 'complete', label: '已完成' },
              { value: 'stopped', label: '暂停/取消' },
            ]}
          />
          <div className="toolbar-right">
            <select value={space} onChange={e => setSpace(e.target.value)} aria-label="场景">
              <option value="">全部场景</option>
              {spaces.filter(s => s.kind !== 'shared').map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <label className="search">
              <Search size={15} />
              <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索标题" />
            </label>
          </div>
        </div>
        {shown.length ? (
          kind === 'task' || kind === 'notable' ? <TaskList tasks={shown} showSpace={!space} /> : <ByDay tasks={shown} showSpace={!space} />
        ) : (
          <Empty title={state.tasks.length ? '没有符合条件的任务' : '还没有任务'}>
            {state.tasks.length ? '换个筛选条件试试。' : '写下一个明确的目标，选择所属场景即可开始。'}
          </Empty>
        )}
      </Card>
    </>
  );
}
