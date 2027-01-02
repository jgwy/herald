import { ArrowRight, CheckCircle2, Compass, Plus } from 'lucide-react';
import { useApp, canCreateTask } from '../context';
import { ACTIVE, formatCount, formatMoney, PLATFORM, SPACE_KIND, isMainTask, relativeTime, tokens } from '../format';
import { connectorHealth, connectorLabel } from '../scenes';
import { DecisionCard, QuestionCard, TaskList } from '../components/TaskRow';
import { Badge, Button, Card, Empty, Stat } from '../components/ui';
import { PageHeader } from './PageHeader';
import { taskAttention } from '../lib/task-view';
import { brand } from '../brand';
import { extensionOnboardingSteps, harnessConnectorIds } from '../extensions';
import { connectorProblemRoute, partitionSpaceConnectors } from '../lib/harness-connectors';
import { renderSlots } from '../components/ExtensionSlot';

import { createTranslator } from '../i18n';
import messages from '../locales/overview';

const tr = createTranslator(messages);

export function Overview() {
  const { state, spaces, connections, navigate, newTask, spaceName } = useApp();
  const running = state.tasks.filter(t => t.status === 'running');
  const queued = state.tasks.filter(t => t.status === 'queued');
  const { decisions, questions, waiting, count } = taskAttention(state);
  const hIds = harnessConnectorIds(state);

  const problems = spaces.flatMap(s =>
    s.connectors
      .map(c => ({ space: s, connector: c, health: connectorHealth(c, connections[s.id]?.[c]) }))
      .filter(x => x.health.tone === 'bad' || x.health.tone === 'warn'),
  );
  const attention = count + problems.length;

  const main = state.tasks.filter(isMainTask);
  const active = main.filter(t => ACTIVE.includes(t.status));
  const recent = [...active, ...main.filter(t => !ACTIVE.includes(t.status))].slice(0, 6);
  const day = state.usageSummary?.day || state.claudeTokens?.day;
  const multiHarness = (state.harnesses?.length || 0) > 1;
  const usageLabel = multiHarness ? tr('dayUsage') : tr('dayPrimary');

  const allSteps = extensionOnboardingSteps(state);
  const pendingSteps = allSteps.filter(step => !step.done?.(state));
  const doneCount = allSteps.length - pendingSteps.length;
  const overviewSlots = renderSlots(state, 'overview', {});

  return (
    <>
      <PageHeader
        title={tr('overview')}
        subtitle={running.length ? tr(running.length === 1 ? 'oneRunning' : 'manyRunning', { count: formatCount(running.length) }) : tr('noneRunning')}
        actions={canCreateTask(state) && <Button onClick={() => newTask()}><Plus size={15} />{tr('newTask')}</Button>}
      />

      {pendingSteps.length > 0 && (
        <section className="onboarding-bar" aria-label={tr('checklist')}>
          <div className="onboarding-head">
            <div className="onboarding-title">
              <Compass size={16} />
              <span>{tr('checklist')}</span>
              <Badge tone="info">{doneCount}/{allSteps.length}</Badge>
            </div>
            <span className="muted small">{tr('remaining', { count: formatCount(pendingSteps.length) })}</span>
          </div>
          <div className="onboarding-progress">
            <div
              className="onboarding-progress-fill"
              style={{ width: `${allSteps.length ? Math.round((doneCount / allSteps.length) * 100) : 0}%` }}
            />
          </div>
          <div className="onboarding-list">
            {pendingSteps.map(step => (
              <div className="onboarding-item" key={step.id}>
                <div className="onboarding-item-main">
                  <strong>{step.title}</strong>
                  {step.description && <span className="muted small">{step.description}</span>}
                </div>
                {step.actionPath && (
                  <button type="button" className="link" onClick={() => navigate(step.actionPath!)}>
                    {step.actionLabel || tr('configure')}<ArrowRight size={14} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {overviewSlots}

      <div className="stats">
        <Stat label={tr('running')} value={formatCount(running.length)} foot={tr('queuedCount', { count: formatCount(queued.length) })} onClick={() => navigate('tasks')} />
        <Stat
          label={tr('needsMe')}
          value={formatCount(count)}
          foot={waiting.length ? tr('waitingCount', { count: formatCount(waiting.length) }) : tr('actionsHint')}
          tone={count ? 'warn' : undefined}
        />
        {state.collab && <Stat
          label={tr('monitored')}
          value={formatCount(state.collab?.chats ?? 0)}
          foot={tr('missedCount', { count: formatCount(state.collab?.pending || 0) })}
          onClick={() => navigate('collab')}
        />}
        {day && <Stat
          label={usageLabel}
          value={tokens(day?.total)}
          foot={tr('usageFoot', { count: formatCount(day.runs), amount: formatMoney(day.apiEquivalentUsd ?? 0) })}
          onClick={() => navigate('usage')}
        />}
      </div>

      {(attention > 0 || !waiting.length) && <Card title={attention ? tr('needsMe') : tr('currentStatus')}>
        {attention === 0 ? (
          <div className="all-clear"><CheckCircle2 size={18} />{tr('clear')}</div>
        ) : (
          <div className="attention">
            {questions.map(q => <QuestionCard key={q.id} question={q} />)}
            {decisions.map(t => <DecisionCard key={t.id} task={t} />)}
            {problems.map(p => {
              const route = connectorProblemRoute(p.space, p.connector, hIds);
              const prefix = route === 'settings/models' ? tr('harnesses') : p.space.name;
              return (
                <div className="attention-item" key={p.space.id + p.connector}>
                  <div className="attention-head">
                    <Badge tone={p.health.tone}>{p.health.label}</Badge>
                    <button
                      type="button"
                      className="link"
                      onClick={() => navigate(route)}
                    >
                      {prefix} · {connectorLabel(p.connector, connections[p.space.id]?.[p.connector])}
                    </button>
                  </div>
                  {connections[p.space.id]?.[p.connector]?.detail && (
                    <p className="muted">{connections[p.space.id]?.[p.connector]?.detail}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>}

      {waiting.length > 0 && (
        <Card title={tr('needsOwner')}>
          <TaskList tasks={waiting} />
        </Card>
      )}

      <div className="columns">
        <Card
          title={tr('recentTasks')}
          actions={<button type="button" className="link" onClick={() => navigate('tasks')}>{tr('allTasks')}<ArrowRight size={14} /></button>}
        >
          {recent.length ? (
            <TaskList tasks={recent} />
          ) : (
            <Empty title={tr('noTasks')} action={canCreateTask(state) && <Button small onClick={() => newTask()}>{tr('newTask')}</Button>}>
              {tr('taskTip', { agent: brand.agent })}
            </Empty>
          )}
        </Card>
        <Card title={tr('activity')} subtitle={tr('live')}>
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
            <Empty title={tr('noRecords')} />
          )}
        </Card>
      </div>

      <Card title={tr('workspaces')}>
        <div className="scene-grid">
          {spaces.map(s => {
            const { sceneConnectors } = partitionSpaceConnectors(s, hIds);
            return (
              <button type="button" className="scene-tile" key={s.id} onClick={() => navigate('scene/' + s.id)}>
                <div className="scene-tile-head">
                  <strong>{s.name}</strong>
                  <small className="muted">{s.platform ? PLATFORM[s.platform] : SPACE_KIND[s.kind]}</small>
                </div>
                <div className="badge-row">
                  {sceneConnectors.length === 0 && (
                    <span className="muted small">
                      {s.kind === 'shared' ? tr('knowledgeOnly') : tr('noConnections')}
                    </span>
                  )}
                  {sceneConnectors.map(c => {
                    const h = connectorHealth(c, connections[s.id]?.[c]);
                    return <Badge key={c} tone={h.tone} dot>{connectorLabel(c, connections[s.id]?.[c])}</Badge>;
                  })}
                </div>
              </button>
            );
          })}
        </div>
      </Card>
    </>
  );
}
