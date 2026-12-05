import { ArrowRight, CheckCircle2, Plus } from 'lucide-react';
import { useApp } from '../context';
import { ACTIVE, NEEDS_OWNER, PLATFORM, SPACE_KIND, isMainTask, relativeTime, tokens } from '../format';
import { connectorHealth, connectorLabel } from '../scenes';
import { DecisionCard, QuestionCard, TaskList } from '../components/TaskRow';
import { Badge, Button, Card, Empty, Stat } from '../components/ui';
import { PageHeader } from './PageHeader';
import { brand } from '../brand';

export function Overview() {
  const { state, spaces, connections, navigate, newTask, spaceName } = useApp();
  const running = state.tasks.filter(t => t.status === 'running');
  const queued = state.tasks.filter(t => t.status === 'queued');
  const decisions = state.tasks.filter(t => NEEDS_OWNER.includes(t.status));

  // Connectors that need the owner's attention, across scenes.
  const problems = spaces.flatMap(s =>
    s.connectors
      .map(c => ({ space: s, connector: c, health: connectorHealth(c, connections[s.id]?.[c]) }))
      .filter(x => x.health.tone === 'bad' || x.health.tone === 'warn'),
  );
  const attention = state.questions.length + decisions.length + problems.length;

  const main = state.tasks.filter(isMainTask);
  const active = main.filter(t => ACTIVE.includes(t.status));
  const recent = [...active, ...main.filter(t => !ACTIVE.includes(t.status))].slice(0, 6);
  const day = state.claudeTokens?.day;

  return (
    <>
      <PageHeader
        title="总览"
        subtitle={running.length ? `${running.length} 项任务正在执行` : '当前没有执行中的任务'}
        actions={<Button onClick={() => newTask()}><Plus size={15} />新建任务</Button>}
      />

      <div className="stats">
        <Stat label="执行中" value={running.length} foot={`${queued.length} 项排队`} onClick={() => navigate('tasks')} />
        <Stat
          label="待你处理"
          value={state.questions.length + decisions.length}
          foot="提问与审批"
          tone={state.questions.length + decisions.length ? 'warn' : undefined}
        />
        <Stat
          label="巡检中的群"
          value={state.collab?.chats ?? 0}
          foot={`${state.collab?.pending || 0} 条呼叫未接单`}
          onClick={() => navigate('collab')}
        />
        <Stat
          label="Claude 近 24 小时"
          value={tokens(day?.total)}
          foot={`${day?.runs || 0} 轮 · 折合 $${day?.apiEquivalentUsd ?? 0}`}
          onClick={() => navigate('usage')}
        />
      </div>

      <Card title="需要你处理" subtitle={attention ? undefined : '一切正常'}>
        {attention === 0 ? (
          <div className="all-clear"><CheckCircle2 size={18} />没有待回答的问题、待批准的任务或异常连接。</div>
        ) : (
          <div className="attention">
            {state.questions.map(q => <QuestionCard key={q.id} question={q} />)}
            {decisions.map(t => <DecisionCard key={t.id} task={t} />)}
            {problems.map(p => (
              <div className="attention-item" key={p.space.id + p.connector}>
                <div className="attention-head">
                  <Badge tone={p.health.tone}>{p.health.label}</Badge>
                  <button type="button" className="link" onClick={() => navigate('scene/' + p.space.id)}>
                    {p.space.name} · {connectorLabel(p.connector, connections[p.space.id]?.[p.connector])}
                  </button>
                </div>
                {connections[p.space.id]?.[p.connector]?.detail && (
                  <p className="muted">{connections[p.space.id]?.[p.connector]?.detail}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="columns">
        <Card
          title="任务"
          actions={<button type="button" className="link" onClick={() => navigate('tasks')}>全部任务<ArrowRight size={14} /></button>}
        >
          {recent.length ? (
            <TaskList tasks={recent} />
          ) : (
            <Empty title="还没有任务" action={<Button small onClick={() => newTask()}>新建任务</Button>}>
              可以在这里提交，也可以在飞书或 QQ 里直接找 {brand.agent}。
            </Empty>
          )}
        </Card>
        <Card title="运行记录" subtitle="实时更新">
          {state.events.length ? (
            <ol className="events">
              {state.events.slice(0, 10).map(e => (
                <li key={e.id}>
                  <span className={`event-kind kind-${e.kind}`} />
                  <div>
                    <p>{e.message}</p>
                    <small className="muted">{relativeTime(e.created)}{e.space_id ? ` · ${spaceName(e.space_id)}` : ''}</small>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <Empty title="暂无记录" />
          )}
        </Card>
      </div>

      <Card title="场景">
        <div className="scene-grid">
          {spaces.map(s => (
            <button type="button" className="scene-tile" key={s.id} onClick={() => navigate('scene/' + s.id)}>
              <div className="scene-tile-head">
                <strong>{s.name}</strong>
                <small className="muted">{s.platform ? PLATFORM[s.platform] : SPACE_KIND[s.kind]}</small>
              </div>
              <div className="badge-row">
                {s.connectors.length === 0 && <span className="muted small">仅知识，无连接</span>}
                {s.connectors.map(c => {
                  const h = connectorHealth(c, connections[s.id]?.[c]);
                  return <Badge key={c} tone={h.tone} dot>{connectorLabel(c, connections[s.id]?.[c])}</Badge>;
                })}
              </div>
            </button>
          ))}
        </div>
      </Card>
    </>
  );
}
