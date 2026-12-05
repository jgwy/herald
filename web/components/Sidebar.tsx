import { Logo } from './Logo';
import { brand, tagline } from '../brand';
import {
  LayoutDashboard, ListChecks, MessagesSquare, BookOpen, BarChart3, ShieldCheck, LogOut, Plus,
  User, Library, Building2, type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context';
import { NEEDS_OWNER, PLATFORM } from '../format';
import { sceneHealth } from '../scenes';
import type { Space } from '../types';

export const GLOBAL_PAGES: { id: string; label: string; icon: LucideIcon }[] = [
  { id: 'overview', label: '总览', icon: LayoutDashboard },
  { id: 'tasks', label: '任务', icon: ListChecks },
  { id: 'collab', label: '群协作', icon: MessagesSquare },
  { id: 'knowledge', label: '知识库', icon: BookOpen },
  { id: 'usage', label: '用量', icon: BarChart3 },
  { id: 'system', label: '系统', icon: ShieldCheck },
];

export function sceneIcon(space: Space): LucideIcon {
  return space.kind === 'private' ? User : space.kind === 'shared' ? Library : Building2;
}

export function Sidebar({ current, sceneId, open, onNavigate, onNewScene, onLogout, online }: {
  current: string;
  sceneId?: string;
  open: boolean;
  onNavigate: (path: string) => void;
  onNewScene: () => void;
  onLogout: () => void;
  online: boolean;
}) {
  const { state, spaces, connections } = useApp();
  const decisions = state.tasks.filter(t => NEEDS_OWNER.includes(t.status)).length + state.questions.length;
  const badges: Record<string, number> = {
    overview: decisions,
    tasks: state.tasks.filter(t => t.status === 'running').length,
    collab: state.collab?.pending || 0,
  };
  return (
    <aside className={open ? 'sidebar open' : 'sidebar'}>
      <button type="button" className="brand" onClick={() => onNavigate('overview')}>
        <Logo />
        <span>
          {brand.agent}
          <small>{tagline()}</small>
        </span>
      </button>

      <nav className="nav">
        {GLOBAL_PAGES.map(p => (
          <button
            type="button"
            key={p.id}
            className={current === p.id ? 'nav-item active' : 'nav-item'}
            onClick={() => onNavigate(p.id)}
          >
            <p.icon size={17} />
            <span>{p.label}</span>
            {badges[p.id] > 0 && (
              <b className={p.id === 'overview' ? 'nav-count warn' : 'nav-count'}>{badges[p.id]}</b>
            )}
          </button>
        ))}
      </nav>

      <div className="nav-label">场景</div>
      <nav className="nav">
        {spaces.map(s => {
          const Icon = sceneIcon(s);
          const tone = sceneHealth(s, connections);
          return (
            <button
              type="button"
              key={s.id}
              className={current === 'scene' && sceneId === s.id ? 'nav-item active' : 'nav-item'}
              onClick={() => onNavigate('scene/' + s.id)}
              title={s.platform ? `${s.name} · ${PLATFORM[s.platform]}` : s.name}
            >
              <Icon size={17} />
              <span className="nav-text">{s.name}</span>
              {s.connectors.length > 0 && <i className={`health-dot ${tone}`} />}
            </button>
          );
        })}
        <button type="button" className="nav-item subtle" onClick={onNewScene}>
          <Plus size={17} />
          <span>新建公司场景</span>
        </button>
      </nav>

      <div className="sidebar-foot">
        <span className={online ? 'live live-on' : 'live'}>{online ? '实时连接' : '连接中断，重连中'}</span>
        <button type="button" className="nav-item" onClick={onLogout}>
          <LogOut size={16} />
          <span>退出登录</span>
        </button>
      </div>
    </aside>
  );
}
