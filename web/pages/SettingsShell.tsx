import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import {
  ArrowLeft, BarChart3, Check, ChevronRight, Cpu, HardDriveDownload, KeyRound,
  LayoutDashboard, ListChecks, LogOut, MessagesSquare, Palette, PanelLeft, Plug, Puzzle,
  ScrollText, Search, ShieldCheck, Users as UsersIcon, X, type LucideIcon,
} from 'lucide-react';
import { applyTheme, brand, getSavedTheme, isTeam, THEMES, type ThemeId } from '../brand';
import { useApp } from '../context';
import { taskAttention } from '../lib/task-view';
import { extensionAuth, extensionSettingsTabs, type SettingsNavGroupId } from '../extensions';
import { normalizeSettingsGroup, type CoreSettingsKey } from '../lib/settings-tabs';
import { ExtensionSlot } from '../components/ExtensionSlot';
import { AgentAvatar } from '../components/Logo';
import { Card } from '../components/ui';
import { FeishuLoginCard, PreferencesCard } from '../connectors/SettingsConnectors';
import { PageHeader } from './PageHeader';
import { Overview } from './Overview';
import { Tasks } from './Tasks';
import Collab from './Collab';
import { Usage } from './Usage';
import { Users } from './Users';
import System, { type SystemSection } from './System';
import { createTranslator, getLocale } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

export type SettingsKey = CoreSettingsKey | (string & {});

type SettingsNavIcon =
  | { icon: LucideIcon; customIcon?: false }
  | { icon: ComponentType<{ size?: number }>; customIcon: true };

type SettingsNavItem = SettingsNavIcon & {
  key: SettingsKey;
  label: string;
  keywords: string;
};

interface SettingsNavGroup {
  id: string;
  label: string;
  items: SettingsNavItem[];
}

const SYSTEM_SECTIONS = new Set<string>(['models', 'secrets', 'mcp', 'skills', 'backup', 'events']);

export function resolveSettingsKey(page: string, id?: string): SettingsKey {
  if (page === 'settings') return id || 'appearance';
  if (page === 'system') return id || 'backup';
  return 'appearance';
}

function AppearanceView() {
  const [theme, setTheme] = useState<ThemeId>(() => getSavedTheme());
  const selectTheme = (next: ThemeId) => {
    setTheme(next);
    applyTheme(next);
  };

  return (
    <>
      <PageHeader title={tr('appearance')} subtitle={tr('appearanceHelp')} />
      <Card title={tr('agentIdentity')}>
        <div className="user-cell">
          <AgentAvatar size={56} name={brand.agent} online />
          <div>
            <strong style={{ fontSize: 16 }}>{brand.agent}</strong>
            <div className="muted small">
              {brand.owner ? tr('ownerName', { name: brand.owner }) : tr('agentConsole')} · {tr('zoneLabel', { zone: brand.timeZone })}
            </div>
          </div>
        </div>
      </Card>
      <Card title={tr('theme')} subtitle={tr('themeHelp')}>
        <div className="theme-grid" role="radiogroup" aria-label={tr('theme')}>
          {THEMES.map(preset => {
            const active = theme === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? 'theme-swatch active' : 'theme-swatch'}
                onClick={() => selectTheme(preset.id)}
              >
                <span
                  className="theme-mini"
                  style={{ background: preset.bg, borderColor: preset.dark ? '#38342E' : '#E3DDD4' }}
                >
                  <span className="theme-mini-rail" style={{ background: preset.surface }} />
                  <span className="theme-mini-body">
                    <span className="theme-mini-b1" style={{ background: preset.dark ? '#2B2925' : '#EFECE6' }} />
                    <span className="theme-mini-b2" style={{ background: preset.bubble }} />
                    <span className="theme-mini-dot" style={{ background: preset.accent }} />
                  </span>
                </span>
                <span className="theme-swatch-foot">
                  <span>{preset.name}</span>
                  {active && <Check size={13} />}
                </span>
              </button>
            );
          })}
        </div>
      </Card>
    </>
  );
}

function AccountView() {
  const { state } = useApp();
  const { accountCards } = extensionAuth(state);
  return (
    <>
      <PageHeader title={tr('account')} subtitle={tr('accountHelp')} />
      <div className="connectors">
        <PreferencesCard key={JSON.stringify(state.preferences)} />
        {state.actor?.role === 'owner' && state.actor.adminView && <FeishuLoginCard />}
        {accountCards.map((AccountCard, i) => <AccountCard key={i} />)}
      </div>
    </>
  );
}

export function SettingsShell({
  activeKey,
  online,
  canManageUsers,
  onSelect,
  onBack,
  onLogout,
}: {
  activeKey: SettingsKey;
  online: boolean;
  canManageUsers?: boolean;
  onSelect: (key: SettingsKey) => void;
  onBack: () => void;
  onLogout: () => void;
}) {
  const { state, spaces } = useApp();
  const [query, setQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => { setDrawerOpen(false); }, [activeKey]);

  const showUsers = Boolean(canManageUsers || isTeam());
  const owner = state.actor?.role === 'owner' && state.actor.adminView;
  const locale = getLocale();
  const extraTabs = useMemo(() => extensionSettingsTabs(state), [state, locale]);
  const groups = useMemo<SettingsNavGroup[]>(() => {
    const extraByGroup: Record<SettingsNavGroupId, SettingsNavItem[]> = {
      general: [],
      system: [],
      runtime: [],
      extensions: [],
    };
    for (const tab of extraTabs) {
      const targetGroup = normalizeSettingsGroup(tab.group);
      const keywords = typeof tab.keywords === 'string' ? tab.keywords : '';
      extraByGroup[targetGroup].push({
        key: tab.id,
        label: tab.label,
        ...(tab.icon ? { icon: tab.icon, customIcon: true as const } : { icon: Puzzle }),
        keywords: [tab.label, tab.id, keywords, tr('extensionKeywords')].filter(Boolean).join(' '),
      });
    }

    const generalItems: SettingsNavItem[] = [
      { key: 'appearance', label: tr('appearance'), icon: Palette, keywords: tr('appearanceKeywords') },
      { key: 'account', label: tr('account'), icon: ShieldCheck, keywords: tr('accountKeywords') },
    ];
    if (showUsers) {
      generalItems.push({ key: 'users', label: tr('teamMembers'), icon: UsersIcon, keywords: tr('teamKeywords') });
    }
    generalItems.push(...extraByGroup.general);

    const base: SettingsNavGroup[] = [
      { id: 'general', label: tr('general'), items: generalItems },
      {
        id: 'system',
        label: tr('agentSystem'),
        items: [
          { key: 'models', label: tr('harnessModels'), icon: Cpu, keywords: tr('harnessKeywords') },
          { key: 'secrets', label: tr('secrets'), icon: KeyRound, keywords: tr('credentialKeywords') },
          { key: 'mcp', label: tr('mcp'), icon: Plug, keywords: tr('mcpKeywords') },
          { key: 'skills', label: tr('skills'), icon: Puzzle, keywords: tr('skillKeywords') },
          { key: 'backup', label: tr('backupService'), icon: HardDriveDownload, keywords: tr('backupKeywords') },
          ...extraByGroup.system,
        ],
      },
      {
        id: 'runtime',
        label: tr('monitoring'),
        items: [
          { key: 'overview', label: tr('overview'), icon: LayoutDashboard, keywords: tr('overviewKeywords') },
          { key: 'tasks', label: tr('queue'), icon: ListChecks, keywords: tr('taskKeywords') },
          { key: 'collab', label: tr('collab'), icon: MessagesSquare, keywords: tr('collabKeywords') },
          { key: 'usage', label: tr('usage'), icon: BarChart3, keywords: tr('usageKeywords') },
          { key: 'events', label: tr('events'), icon: ScrollText, keywords: tr('eventKeywords') },
          ...extraByGroup.runtime,
        ],
      },
    ];
    if (extraByGroup.extensions.length > 0) {
      base.push({
        id: 'extensions',
        label: tr('extensions'),
        items: extraByGroup.extensions,
      });
    }
    if (!owner) {
      for (const group of base) group.items = group.items.filter(item => item.key !== 'secrets' && item.key !== 'mcp');
    }
    return base;
  }, [extraTabs, showUsers, owner, locale]);

  const decisions = taskAttention(state).count;
  const runningTasks = state.tasks.filter(t => t.status === 'running').length;
  const collabPending = state.collab?.pending || 0;
  const skillsCount = (state.skills || []).length;
  const mcpCount = state.mcpCount || 0;

  const metaCount: Record<string, { value: number; warn?: boolean; subtle?: boolean }> = {
    ...(decisions > 0 ? { overview: { value: decisions, warn: true } } : {}),
    ...(runningTasks > 0 ? { tasks: { value: runningTasks } } : {}),
    ...(collabPending > 0 ? { collab: { value: collabPending } } : {}),
    ...(mcpCount > 0 ? { mcp: { value: mcpCount, subtle: true } } : {}),
    ...(skillsCount > 0 ? { skills: { value: skillsCount, subtle: true } } : {}),
  };

  const q = query.trim().toLowerCase();
  const filteredGroups = useMemo(() => {
    if (!q) return groups;
    return groups
      .map(g => ({
        ...g,
        items: g.items.filter(item =>
          item.label.toLowerCase().includes(q)
          || item.keywords.toLowerCase().includes(q)
          || g.label.toLowerCase().includes(q),
        ),
      }))
      .filter(g => g.items.length > 0);
  }, [groups, q]);

  const currentMeta = useMemo(() => {
    for (const g of groups) {
      const found = g.items.find(i => i.key === activeKey);
      if (found) return { group: g.label, item: found };
    }
    return { group: groups[0].label, item: groups[0].items[0] };
  }, [groups, activeKey]);

  const effectiveKey = currentMeta.item.key;

  const renderContent = () => {
    switch (effectiveKey) {
      case 'appearance': return <AppearanceView />;
      case 'account': return <AccountView />;
      case 'users': return <Users spaces={spaces} />;
      case 'overview': return <Overview />;
      case 'tasks': return <Tasks />;
      case 'collab': return <Collab />;
      case 'usage': return <Usage />;
      default: {
        if (SYSTEM_SECTIONS.has(effectiveKey)) {
          return <System section={effectiveKey as SystemSection} embedded />;
        }
        const extTab = extraTabs.find(t => t.id === effectiveKey);
        if (extTab) {
          return (
            <ExtensionSlot key={`${state.actor?.userId}:${extTab.id}`} name={extTab.label || extTab.id}>
              <extTab.component />
            </ExtensionSlot>
          );
        }
        return <AppearanceView />;
      }
    }
  };

  return (
    <div className="st-shell">
      {drawerOpen && <div className="st-scrim" onClick={() => setDrawerOpen(false)} />}

      <aside className={drawerOpen ? 'st-nav open' : 'st-nav'} aria-label={tr('settingsNav')}>
        <div className="st-nav-top">
          <button type="button" className="st-back-btn" onClick={onBack}>
            <ArrowLeft size={15} />
            <span>{tr('backToChat')}</span>
          </button>
          <div className="st-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              ref={searchInput}
              autoComplete="off"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={tr('settingsPlaceholder')}
              aria-label={tr('searchSettings')}
            />
            {query && (
              <button
                type="button"
                className="st-search-clear"
                aria-label={tr('clearSearch')}
                onClick={() => {
                  setQuery('');
                  searchInput.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <nav className="st-nav-scroll">
          {filteredGroups.map(group => (
            <div key={group.id} className="st-group">
              <div className="st-group-label">{group.label}</div>
              {group.items.map(item => {
                const active = effectiveKey === item.key;
                const badge = metaCount[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={active ? 'st-item active' : 'st-item'}
                    onClick={() => onSelect(item.key)}
                  >
                    {item.customIcon ? (
                      <item.icon size={15} />
                    ) : (
                      <item.icon size={15} strokeWidth={active ? 2.1 : 1.75} />
                    )}
                    <span className="st-item-label">{item.label}</span>
                    {badge && (
                      <b className={badge.subtle ? 'st-count subtle' : badge.warn ? 'st-count warn' : 'st-count'}>
                        {badge.value}
                      </b>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          {filteredGroups.length === 0 && <div className="st-empty-search">{tr('noMatches')}</div>}
        </nav>

        <div className="st-nav-foot">
          <div className="st-account">
            <AgentAvatar size={28} name={brand.agent} online={online} />
            <div className="st-account-meta">
              <strong>{brand.agent}</strong>
              <small>{online ? tr('online') : tr('offline')}</small>
            </div>
          </div>
          <button type="button" className="st-logout-btn" onClick={onLogout} title={tr('signOut')}>
            <LogOut size={14} />
            <span>{tr('signOutShort')}</span>
          </button>
        </div>
      </aside>

      <section className="st-main">
        <header className="st-topbar">
          <div className="st-topbar-left">
            <button
              type="button"
              className="st-mobile-toggle"
              onClick={() => setDrawerOpen(v => !v)}
              aria-label={tr('toggleSettings')}
            >
              <PanelLeft size={15} />
              <span>{tr('menu')}</span>
            </button>
            <div className="st-crumb">
              <span className="st-crumb-root">{tr('settings')}</span>
              <ChevronRight size={13} />
              <span className="st-crumb-group">{currentMeta.group}</span>
              <ChevronRight size={13} />
              <strong>{currentMeta.item.label}</strong>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onBack} title={tr('backToChat')} aria-label={tr('backToChat')}>
            <X size={16} />
          </button>
        </header>

        <div className="st-body">
          <div className="st-container">
            {renderContent()}
          </div>
        </div>
      </section>
    </div>
  );
}

export default SettingsShell;
