// The agent's and owner's names, mode, time zone (GET /api/auth/status), and curated warm-paper theme system.

import {tr} from './lib/shell-text.ts';

export type ThemeId =
  | 'warm-paper'
  | 'forest-sage'
  | 'slate-indigo'
  | 'apricot-dusk'
  | 'mono-ink'
  | 'charcoal-dark';

export interface ThemeDef {
  id: ThemeId;
  name: string;
  bg: string;
  surface: string;
  bubble: string;
  accent: string;
  ink: string;
  dark?: boolean;
}

export const THEMES: ThemeDef[] = [
  { id: 'warm-paper', get name() {return tr('warm');}, bg: '#FAF9F7', surface: '#FFFFFF', bubble: '#EFE6D8', accent: '#B85D32', ink: '#22201D' },
  { id: 'forest-sage', get name() {return tr('forest');}, bg: '#F6F8F6', surface: '#FFFFFF', bubble: '#E1EFE6', accent: '#2F6F4E', ink: '#1D2922' },
  { id: 'slate-indigo', get name() {return tr('indigo');}, bg: '#F7F8FA', surface: '#FFFFFF', bubble: '#E3ECF8', accent: '#335C9E', ink: '#1C2434' },
  { id: 'apricot-dusk', get name() {return tr('apricot');}, bg: '#FBF8F5', surface: '#FFFFFF', bubble: '#F4E2D5', accent: '#C2563A', ink: '#2B211C' },
  { id: 'mono-ink', get name() {return tr('ink');}, bg: '#FAFAFA', surface: '#FFFFFF', bubble: '#E8E8E3', accent: '#3F3E3A', ink: '#141413' },
  { id: 'charcoal-dark', get name() {return tr('charcoal');}, bg: '#171614', surface: '#201E1B', bubble: '#382E26', accent: '#E08355', ink: '#F2EFE9', dark: true },
];

const THEME_STORAGE_KEY = 'herald_theme';

function resolveTheme(id?: string | null): ThemeDef {
  return THEMES.find(t => t.id === id) || THEMES[0];
}

export function getSavedTheme(): ThemeId {
  if (typeof window === 'undefined') return 'warm-paper';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return resolveTheme(raw).id;
  } catch {
    return 'warm-paper';
  }
}

/**
 * Persists the theme in localStorage (`herald_theme`) and sets `data-theme` on <html>.
 * Never mutates inline `documentElement.style` properties so plugin `theme.cssVars` remain intact.
 */
export function applyTheme(id?: string | null): ThemeId {
  const theme = resolveTheme(id);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme.id;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = theme.bg;
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme.id);
  } catch {
    // Ignore storage errors in private/restricted browsers.
  }
  return theme.id;
}

export function initSavedTheme(): ThemeId {
  return applyTheme(getSavedTheme());
}

export const brand = {
  agent: 'Herald',
  owner: '',
  orgName: '',
  tagline: '',
  mode: 'personal' as 'personal' | 'team',
  avatarUrl: '',
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
};

export const setBrand = (s: {
  agent?: string;
  owner?: string;
  orgName?: string;
  tagline?: string;
  mode?: 'personal' | 'team';
  avatarUrl?: string;
  timeZone?: string;
}) => {
  if (s.agent) brand.agent = s.agent;
  if (s.orgName !== undefined) brand.orgName = s.orgName;
  if (s.tagline !== undefined) brand.tagline = s.tagline;
  if (s.owner !== undefined) brand.owner = s.owner;
  if (s.mode === 'team' || s.mode === 'personal') brand.mode = s.mode;
  if (s.avatarUrl !== undefined) brand.avatarUrl = s.avatarUrl || '';
  if (s.timeZone) brand.timeZone = s.timeZone;
  if (typeof document !== 'undefined' && brand.agent) {
    document.title = `${brand.agent} · ${tr('dashboard')}`;
  }
};

export const isTeam = () => brand.mode === 'team';
export const orgLabel = () => brand.orgName || brand.agent;
export const tagline = () => brand.tagline || (isTeam()
    ? tr('team',{agent:brand.agent})
    : brand.owner ? tr('personalOwner',{owner:brand.owner}) : tr('personal'));
