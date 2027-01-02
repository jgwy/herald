import {LanguagePicker} from './LanguagePicker';
import {tr} from '../lib/shell-text';
import { useState, type ComponentType } from 'react';
import {
  BarChart3, Building2, Library, ListChecks, LogOut, MessageSquare, MessagesSquare,
  Plus, Puzzle, Settings, ShieldCheck, Terminal, User, Users, LayoutDashboard, BookOpen, PanelLeftClose, PanelLeftOpen, type LucideIcon,
} from 'lucide-react';
import { AgentAvatar } from './Logo';
import { brand, tagline } from '../brand';
import { useApp, hasAdminView } from '../context';
import { PLATFORM } from '../format';
import { taskAttention } from '../lib/task-view';
import { sceneHealth } from '../scenes';
import { applyExtensionNavFilters, extensionNavFilters, extensionNavOverrides, extensionPages, extensionSidebarWidgets, extensionTheme, harnessConnectorIds, type NavEntry } from '../extensions';
import { partitionSpaceConnectors } from '../lib/harness-connectors';
import { renderSlots } from './ExtensionSlot';
import type { Space } from '../types';

export const GLOBAL_PAGES: { id: string; label: string; icon: LucideIcon }[] = [
  { id: 'chat', get label() {return tr('chat');}, icon: MessageSquare },
  { id: 'overview', get label() {return tr('overview');}, icon: LayoutDashboard },
  { id: 'tasks', get label() {return tr('tasks');}, icon: ListChecks },
  { id: 'knowledge', get label() {return tr('knowledge');}, icon: BookOpen },
  { id: 'collab', get label() {return tr('collab');}, icon: MessagesSquare },
  { id: 'usage', get label() {return tr('usage');}, icon: BarChart3 },
  { id: 'system', get label() {return tr('system');}, icon: ShieldCheck },
  { id: 'users', get label() {return tr('users');}, icon: Users },
  { id: 'settings', get label() {return tr('settings');}, icon: Settings },
];

const SIDEBAR_CORE_IDS = ['chat', 'overview', 'tasks', 'knowledge'];

export function sceneIcon(space: Pick<Space, 'kind'>): LucideIcon {
  return space.kind === 'private' ? User
    : space.kind === 'shared' ? Library
    : space.kind === 'guest' ? Terminal
    : Building2;
}

export function Sidebar({
  current,
  sceneId,
  open,
  canManageUsers,
  onNavigate,
  onNewScene,
  onLogout,
  online,
}: {
  current: string;
  sceneId?: string;
  open: boolean;
  canManageUsers?: boolean;
  onNavigate: (path: string) => void;
  onNewScene: () => void;
  onLogout: () => void;
  online: boolean;
}) {
  const { state, spaces, connections } = useApp();
  const navOverrides = extensionNavOverrides(state);
  const [collapsed, setCollapsed] = useState<boolean>();
  const rail = navOverrides.rail !== undefined && (collapsed ?? navOverrides.rail);
  const toggleLabel = rail ? tr('expand') : tr('collapse');
  const sidebarWidgets = extensionSidebarWidgets(state);
  const footerSlots = renderSlots(state, 'sidebarFooter', {});
  const theme = extensionTheme(state);
  const BrandLogo = theme.logo;

  const showUsers = Boolean(canManageUsers);
  const decisions = taskAttention(state).count;
  const badges: Record<string, number> = {
    overview: decisions,
    tasks: state.tasks.filter(t => t.status === 'running').length,
    collab: state.collab?.pending || 0,
  };

  const primaryPages = [
    ...GLOBAL_PAGES.filter(p => SIDEBAR_CORE_IDS.includes(p.id)),
    ...extensionPages(state).filter(p => !p.hidden),
    ...(showUsers ? [{ id: 'users', get label() {return tr('users');}, icon: Users }] : []),
  ].filter(p => !navOverrides.hide.has(p.id))
    .map(p => ({ ...p, label: navOverrides.rename[p.id] || p.label, icon: p.icon || Puzzle }));

  const hIds = harnessConnectorIds(state);
  const showSettings = hasAdminView(state) && !navOverrides.hide.has('settings') && !navOverrides.hide.has('system');
  const settingsActive = current === 'settings' || current === 'system' || current === 'usage' || current === 'collab';

  const navFilters = extensionNavFilters(state);
  let visiblePrimaryPages: Array<{ id: string; label: string; path: string; icon: ComponentType<{ size?: number }>; badge: number }> = primaryPages.map(p => ({
    id: p.id,
    label: p.label,
    path: p.id,
    icon: p.icon,
    badge: badges[p.id] || 0,
  }));
  let showSpacesSection = true;
  let spacesLabel = tr('spaces');
  let visibleSpaces = spaces;
  let visibleShowSettings = showSettings;
  let settingsLabel = navOverrides.rename.settings || tr('settings');

  if (navFilters.length > 0) {
    const entries: NavEntry[] = [
      ...visiblePrimaryPages.map(p => ({
        kind: 'page' as const,
        id: p.id,
        label: p.label,
        path: p.path,
        ...(p.badge > 0 ? { badge: p.badge } : {}),
        group: 'primary',
      })),
      { kind: 'section', id: 'spaces', label: spacesLabel, group: 'spaces' },
      ...spaces.map(s => ({
        kind: 'space' as const,
        id: s.id,
        label: s.name,
        path: 'scene/' + encodeURIComponent(s.id),
        group: 'spaces',
        meta: { kind: s.kind, platform: s.platform },
      })),
      ...(showSettings ? [{
        kind: 'page' as const,
        id: 'settings',
        label: settingsLabel,
        path: 'settings',
        ...(state.collab?.pending ? { badge: state.collab.pending } : {}),
        group: 'footer',
      }] : []),
    ];
    const filtered = applyExtensionNavFilters(entries, navFilters, state);
    const primaryById = new Map(visiblePrimaryPages.map(p => [p.id, p]));
    const spaceById = new Map(spaces.map(s => [s.id, s]));

    visiblePrimaryPages = filtered
      .filter(e => e.kind === 'page' && e.group !== 'footer' && e.id !== 'settings')
      .map(e => {
        const orig = primaryById.get(e.id);
        return {
          id: e.id,
          label: e.label,
          path: e.path || orig?.path || e.id,
          icon: orig?.icon || Puzzle,
          badge: e.badge ?? orig?.badge ?? 0,
        };
      });

    const spacesSectionEntry = filtered.find(e => e.kind === 'section' && e.id === 'spaces');
    showSpacesSection = Boolean(spacesSectionEntry);
    if (spacesSectionEntry) spacesLabel = spacesSectionEntry.label;
    visibleSpaces = filtered
      .filter(e => e.kind === 'space')
      .flatMap(e => {
        const orig = spaceById.get(e.id);
        return orig ? [{ ...orig, name: e.label }] : [];
      });

    const settingsEntry = filtered.find(e => e.kind === 'page' && (e.id === 'settings' || e.group === 'footer'));
    visibleShowSettings = showSettings && Boolean(settingsEntry);
    if (settingsEntry) settingsLabel = settingsEntry.label;
  }

  return (
    <aside className={`sidebar${open ? ' open' : ''}${rail ? ' sidebar-rail' : ''}`}>
      <button type="button" className="brand" aria-label={brand.agent} title={brand.agent} onClick={() => onNavigate(navOverrides.defaultPage || 'chat')}>
        {BrandLogo ? (
          <BrandLogo size={32} />
        ) : (
          <AgentAvatar size={34} name={brand.agent} online={online} />
        )}
        <span className="brand-text">
          <strong>{brand.agent}</strong>
          <small>{theme.tagline || tagline()}</small>
        </span>
      </button>
      {navOverrides.rail !== undefined && (
        <button type="button" className="nav-item sidebar-toggle" aria-label={toggleLabel} title={toggleLabel}
          aria-expanded={!rail} onClick={() => setCollapsed(!rail)}>
          {rail ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          <span>{toggleLabel}</span>
        </button>
      )}

      <div className="sidebar-scroll">
        <nav className="nav" aria-label={tr('nav')}>
          {visiblePrimaryPages.map(p => (
            <button
              type="button"
              key={p.id}
              title={p.label}
              aria-label={p.label}
              aria-current={current === p.id ? 'page' : undefined}
              className={current === p.id ? 'nav-item active' : 'nav-item'}
              onClick={() => onNavigate(p.path)}
            >
              <p.icon size={17} />
              <span>{p.label}</span>
              {p.badge > 0 && (
                <b className={p.id === 'overview' ? 'nav-count warn' : 'nav-count'}>{p.badge}</b>
              )}
            </button>
          ))}
        </nav>

        {sidebarWidgets.length > 0 && (
          <div className="sidebar-widgets">
            {sidebarWidgets.map((Widget, i) => <Widget key={i} />)}
          </div>
        )}

        {showSpacesSection && (
          <>
            <div className="nav-label">{spacesLabel}</div>
            <nav className="nav" aria-label={tr('workspaceNav')}>
              {visibleSpaces.map(s => {
                const Icon = sceneIcon(s);
                const { sceneConnectors } = partitionSpaceConnectors(s, hIds);
                const tone = sceneHealth(s, connections, s.kind === 'private' ? hIds : undefined);
                return (
                  <button
                    type="button"
                    key={s.id}
                    className={current === 'scene' && sceneId === s.id ? 'nav-item active' : 'nav-item'}
                    aria-current={current === 'scene' && sceneId === s.id ? 'page' : undefined}
                    aria-label={s.name}
                    onClick={() => onNavigate('scene/' + encodeURIComponent(s.id))}
                    title={s.platform ? `${s.name} · ${PLATFORM[s.platform]}` : s.name}
                  >
                    <Icon size={17} />
                    <span className="nav-text">{s.name}</span>
                    {sceneConnectors.length > 0 && <i className={`health-dot ${tone}`} />}
                  </button>
                );
              })}
              {hasAdminView(state) && <button type="button" className="nav-item subtle" title={tr('newSpace')} onClick={onNewScene}>
                <Plus size={17} />
                <span>{tr('newSpace')}</span>
              </button>}
            </nav>
          </>
        )}
      </div>

      <div className="sidebar-foot">
        <LanguagePicker account />
        {footerSlots.length > 0 && <div className="sidebar-slots">{footerSlots}</div>}
        {visibleShowSettings && (
          <button
            type="button"
            className={settingsActive ? 'nav-item active' : 'nav-item'}
            title={settingsLabel}
            aria-label={settingsLabel}
            aria-current={settingsActive ? 'page' : undefined}
            onClick={() => onNavigate('settings')}
          >
            <Settings size={17} />
            <span>{settingsLabel}</span>
            {(state.collab?.pending || 0) > 0 && <b className="nav-count">{state.collab!.pending}</b>}
          </button>
        )}
        <span className={online ? 'live live-on' : 'live'}>{online ? tr('live') : tr('offline')}</span>
        <button type="button" className="nav-item" title={tr('logout')} onClick={onLogout}>
          <LogOut size={16} />
          <span>{tr('logout')}</span>
        </button>
      </div>
    </aside>
  );
}
