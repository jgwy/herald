import { Fragment, useState, type ReactNode } from 'react';
import { ArrowRight, ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { useApp, canCreateTask } from '../context';
import { PLATFORM, SPACE_KIND, isMainTask } from '../format';
import type { AppState, ConnectorId, Space, SpaceKind } from '../types';
import { FileBrowser } from '../components/FileBrowser';
import { SpaceLanguage } from '../components/LanguagePicker';
import { TaskList } from '../components/TaskRow';
import { Badge, Button, Card, Empty } from '../components/ui';
import { GitLabConnector } from '../connectors/GitLabConnector';
import { PageHeader } from './PageHeader';
import { extensionConnector, harnessConnectorIds } from '../extensions';
import { partitionSpaceConnectors } from '../lib/harness-connectors';
import { renderSlots } from '../components/ExtensionSlot';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

function renderConnector(state: AppState, space: Space, connector: ConnectorId): ReactNode {
  switch (connector) {
    case 'gitlab': return <GitLabConnector key={connector} space={space.id} />;
    default: {
      const ExtCard = extensionConnector(state, connector);
      return ExtCard ? <ExtCard key={connector} space={space.id} /> : null;
    }
  }
}

export function Scene({ id }: { id?: string }) {
  const { state, spaces, navigate, newTask } = useApp();
  const space = spaces.find(s => s.id === id);
  const [filesOpen, setFilesOpen] = useState(false);
  if (!space) {
    return (
      <Card>
        <Empty title={tr('workspaceMissing')} action={<Button small onClick={() => navigate('overview')}>{tr('backOverview')}</Button>} />
      </Card>
    );
  }
  const ABOUT: Record<SpaceKind | 'qq', string> = {
    private: tr('privateInfo'),
    shared: tr('sharedInfo'),
    company: tr('companyInfo'),
    guest: tr('guestInfo'),
    qq: tr('qqInfo'),
  };

  const tasks = state.tasks.filter(t => t.space_id === space.id && isMainTask(t));
  const docCount = (state.documents || []).filter(d => d.space_id === space.id).length;
  const isSupervisor = state.supervisor?.spaceId === space.id;
  const headerSlots = renderSlots(state, 'sceneHeader', { spaceId: space.id });
  const bodySlots = renderSlots(state, 'sceneBody', { spaceId: space.id });
  const { sceneConnectors } = partitionSpaceConnectors(space, harnessConnectorIds(state));

  return (
    <Fragment key={space.id}>
      <PageHeader
        eyebrow={
          <span className="badge-row">
            <Badge>{SPACE_KIND[space.kind]}</Badge>
            {space.platform && <Badge tone="info">{PLATFORM[space.platform]}</Badge>}
            {isSupervisor && <Badge tone="info">{tr('ownerEntry')}</Badge>}
          </span>
        }
        title={space.name}
        subtitle={ABOUT[space.platform === 'qq' ? 'qq' : space.kind]}
        actions={canCreateTask(state, space.id) && (
          <>
            <SpaceLanguage space={space} />
            <Button onClick={() => newTask(space.id)}><Plus size={15} />{tr('newTask')}</Button>
          </>
        )}
      />

      {headerSlots}

      {sceneConnectors.length > 0 && (
        <>
          <h2 className="group-title">{tr('connections')}</h2>
          <div className="connectors">
            {sceneConnectors.map(c => renderConnector(state, space, c))}
          </div>
        </>
      )}

      {bodySlots}

      <h2 className="group-title">{tr('content')}</h2>
      <div className="columns">
        {space.kind !== 'shared' && (
          <Card
            title={tr('recentTasks')}
            actions={<button type="button" className="link" onClick={() => navigate(`tasks?space=${encodeURIComponent(space.id)}`)}>{tr('allTasks')}<ArrowRight size={14} /></button>}
          >
            {tasks.length ? <TaskList tasks={tasks} limit={8} showSpace={false} /> : <Empty title={tr('noRecentTasks')} />}
          </Card>
        )}
        <Card
          title={tr('knowledge')}
          actions={<button type="button" className="link" onClick={() => navigate('knowledge/' + space.id)}>{tr('openKnowledge')}<ArrowRight size={14} /></button>}
        >
          <p className="muted">
            {state.documents ? tr('documentCount', { count: docCount }) : ''}
            {space.kind === 'shared' ? tr('sharedDocs') : space.kind === 'guest' ? tr('guestDocs') : tr('privateDocs')}
          </p>
        </Card>
      </div>

      {space.kind !== 'shared' && (
        <Card>
          <button type="button" className="section-toggle" onClick={() => setFilesOpen(!filesOpen)} aria-expanded={filesOpen}>
            {filesOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            {tr('workingFiles')}
          </button>
          {filesOpen && <FileBrowser space={space.id} />}
        </Card>
      )}
    </Fragment>
  );
}
