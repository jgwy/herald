import { Fragment, useState, type ReactNode } from 'react';
import { ArrowRight, ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { useApp } from '../context';
import { PLATFORM, SPACE_KIND, isMainTask } from '../format';
import type { ConnectorId, Space } from '../types';
import { FileBrowser } from '../components/FileBrowser';
import { TaskList } from '../components/TaskRow';
import { Badge, Button, Card, Empty } from '../components/ui';
import { GitLabConnector } from '../connectors/GitLabConnector';
import { FeishuLoginCard, PreferencesCard } from '../connectors/SettingsConnectors';
import { PageHeader } from './PageHeader';
import { extensionConnector } from '../extensions';
import type { AppState } from '../types';

const ABOUT: Record<string, string> = {
  private: '只属于你的全局记忆。这里也配置所有场景共用的执行账号、扩展的连接和预算。',
  shared: '允许在各场景间共享的长期偏好、技术栈与通用知识。没有聊天连接。',
  company: '独立的资料、上下文、工作目录和执行容器；公司内各群共享工作库。',
  qq: '你的个人 QQ：独立的资料、上下文和工作目录，只通过 QQ 机器人收发消息。',
};

/** Only the connectors this scene has are rendered. */
function renderConnector(state: AppState, space: Space, connector: ConnectorId): ReactNode {
  switch (connector) {
    case 'gitlab': return <GitLabConnector key={connector} space={space.id} />;
    default: {
      // A channel's, harness's or extension's card (web/extensions.ts); its id matches the server-side connector.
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
        <Empty title="场景不存在" action={<Button small onClick={() => navigate('overview')}>回到总览</Button>} />
      </Card>
    );
  }
  const tasks = state.tasks.filter(t => t.space_id === space.id && isMainTask(t));
  const docCount = (state.documents || []).filter(d => d.space_id === space.id).length;
  const isSupervisor = state.supervisor?.spaceId === space.id;

  return (
    <Fragment key={space.id}>
      <PageHeader
        eyebrow={
          <span className="badge-row">
            <Badge>{SPACE_KIND[space.kind]}</Badge>
            {space.platform && <Badge tone="info">{PLATFORM[space.platform]}</Badge>}
            {isSupervisor && <Badge tone="info">本人全局入口</Badge>}
          </span>
        }
        title={space.name}
        subtitle={ABOUT[space.platform === 'qq' ? 'qq' : space.kind]}
        actions={space.kind !== 'shared' && <Button onClick={() => newTask(space.id)}><Plus size={15} />新建任务</Button>}
      />

      {space.connectors.length > 0 && (
        <>
          <h2 className="group-title">连接</h2>
          <div className="connectors">
            {space.connectors.map(c => renderConnector(state, space, c))}
            {space.kind === 'private' && <><FeishuLoginCard /><PreferencesCard /></>}
          </div>
        </>
      )}

      <h2 className="group-title">内容</h2>
      <div className="columns">
        {space.kind !== 'shared' && (
          <Card
            title="最近任务"
            actions={tasks.length > 0 && <button type="button" className="link" onClick={() => navigate(`tasks?space=${encodeURIComponent(space.id)}`)}>全部任务<ArrowRight size={14} /></button>}
          >
            {tasks.length ? <TaskList tasks={tasks} limit={8} showSpace={false} /> : <Empty title="这个场景还没有任务" />}
          </Card>
        )}
        <Card
          title="知识"
          actions={<button type="button" className="link" onClick={() => navigate('knowledge/' + space.id)}>打开知识库<ArrowRight size={14} /></button>}
        >
          <p className="muted">
            {state.documents ? `${docCount} 篇资料。` : ''}
            {space.kind === 'shared' ? '这里的资料对所有场景可见。' : '只在本场景内使用；需要共享的内容请放到共同知识。'}
          </p>
        </Card>
      </div>

      {space.kind !== 'shared' && (
        <Card>
          <button type="button" className="section-toggle" onClick={() => setFilesOpen(!filesOpen)} aria-expanded={filesOpen}>
            {filesOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            工作目录文件
          </button>
          {filesOpen && <FileBrowser space={space.id} />}
        </Card>
      )}
    </Fragment>
  );
}
