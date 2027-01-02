import type { AppState } from '../types';

export const SETTINGS_NAV_GROUPS = ['general', 'system', 'runtime', 'extensions'] as const;
export type SettingsNavGroupId = (typeof SETTINGS_NAV_GROUPS)[number];

const GROUP_SET = new Set<string>(SETTINGS_NAV_GROUPS);

/** Built-in SettingsShell keys that extension settings tabs must never shadow. */
export const CORE_SETTINGS_KEYS = [
  'appearance',
  'account',
  'users',
  'models',
  'secrets',
  'mcp',
  'skills',
  'backup',
  'overview',
  'tasks',
  'collab',
  'usage',
  'events',
] as const;

export type CoreSettingsKey = (typeof CORE_SETTINGS_KEYS)[number];

/** Core SettingsShell keys that extension settings tabs must never shadow. */
export const RESERVED_SETTINGS_KEYS: ReadonlySet<string> = new Set<string>(CORE_SETTINGS_KEYS);

export function normalizeSettingsGroup(group?: string): SettingsNavGroupId {
  return group && GROUP_SET.has(group) ? (group as SettingsNavGroupId) : 'extensions';
}

export interface SettingsTabMeta {
  id: string;
  label: string;
  group?: SettingsNavGroupId;
  order?: number;
  keywords?: string;
  visible?: (state: AppState) => boolean;
}

/**
 * Filter, deduplicate, and stably sort extension settings tabs for the current state.
 * Reserved core keys are skipped so extensions cannot shadow built-in security/account views.
 * Throwing `visible(state)` predicates fail closed without crashing the Settings shell.
 */
export function resolveExtensionSettingsTabs<T extends SettingsTabMeta>(
  tabs: readonly T[],
  state: AppState,
): T[] {
  const seen = new Set<string>();
  const kept: { tab: T; index: number }[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (!tab?.id || RESERVED_SETTINGS_KEYS.has(tab.id) || seen.has(tab.id)) continue;
    let show = true;
    if (tab.visible) {
      try { show = Boolean(tab.visible(state)); }
      catch { show = false; }
    }
    if (!show) continue;
    seen.add(tab.id);
    kept.push({ tab, index: i });
  }
  const orderOf = (tab: T) => (typeof tab.order === 'number' && Number.isFinite(tab.order) ? tab.order : 100);
  kept.sort((a, b) => orderOf(a.tab) - orderOf(b.tab) || a.index - b.index);
  return kept.map(x => x.tab);
}
