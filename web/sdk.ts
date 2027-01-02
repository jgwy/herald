import {useContext, useMemo} from 'react';
import {validateLocalePack} from '../core/i18n/shared.ts';
export {validateLocalePack};
export {getLocale, useLocale, useLocale as useHeraldLocale, createTranslator, t, translate, extensionText, useExtensionText} from './i18n';
export type {Locale, LocalePack, Catalog, Params} from './i18n';
// The dashboard SDK: the only part of web/ that components' web parts (channels/<id>/web, harnesses/<id>/web,
// extensions/<id>/web) import. Everything here is a stable surface; the rest of web/ is the dashboard's own and may
// change without notice. scripts/check refuses a web part that reaches past it.
//
//   import {ConnectorCard, useApp, type ExtensionWeb} from '../../../web/sdk';

// ---- talking to the server: request(path, method, body) for your own routes; api for the core's
export {api, request, ApiError} from './api';
export type {WeixinLogin} from './api';
// ---- app state (useApp().state is /api/state; state.extensions[<name>] is your extension's state()) and async data
export {useApp} from './context';
export type {AppContextValue} from './context';
export {useAsync} from './hooks';
// ---- building blocks
export {Button, useBusy, Field, Checkbox, SecretField, Badge, Card, Empty, Loading, ErrorNote, Note, Stat, Dialog, secretSaved, Tabs, Facts} from './components/ui';
export {ConnectorCard, lines} from './connectors/ConnectorCard';
export {RevokeButton} from './connectors/RevokeButton';
export {Section} from './components/Section';
// ---- what a web part exports, and the shapes of the dashboard's data
export type {
  ExtensionWeb,
  ExtensionPage,
  ExtensionSettingsTab,
  SettingsNavGroupId,
  ExtensionOnboardingStep,
  ExtensionNavOverrides,
  NavEntryKind,
  NavEntry,
  ExtensionNavFilter,
  ShellRoute,
  ShellRenderProps,
  ExtensionAuthWeb,
  ExtensionTheme,
  ExtensionSlots,
  ChatAsideContext,
  ChatAsideProps,
} from './extensions';
export type * from './types';

// ---- added for components (channels, harnesses and extensions import only the SDK)
export {brand} from './brand';
export {formatTime} from './format';

// ---- external workspaces and typed, actor-scoped state
import {api as coreApi} from './api';
import {AppContext, useApp as useDashboard, type AppContextValue} from './context';
import {useRoute} from './hooks';
import type {ExtensionWeb} from './extensions';
import type {AppState} from './types';
export {isTeam, orgLabel, tagline, THEMES, getSavedTheme, applyTheme} from './brand';
export {canWrite, canCreateTask, hasAdminView} from './context';
export {Markdown} from './components/Markdown';

export interface HeraldStateHandle {
  state: AppState;
  loading: boolean;
  refresh: () => Promise<void>;
  run: AppContextValue['run'];
}

export type HeraldApi = typeof coreApi;

export interface HeraldRouteHandle {
  page: string;
  id?: string;
  query?: string;
  navigate: (path: string) => void;
}

/** Stable host state hook for extension pages and custom shells. */
export function useHeraldState(): HeraldStateHandle {
  const {state, refresh, run} = useDashboard();
  return useMemo(() => ({state, loading: false, refresh, run}), [state, refresh, run]);
}

/** Stable host API client hook for extension pages and custom shells. */
export function useHeraldApi(): HeraldApi {
  return coreApi;
}

/** Stable host hash-route hook returning the active `{page, id, query, navigate}`. */
export function useHeraldRoute(): HeraldRouteHandle {
  const [route, go] = useRoute();
  const ctx = useContext(AppContext);
  const navigate = ctx?.navigate ?? go;
  return useMemo(
    () => ({page: route.page, id: route.id, query: route.query, navigate}),
    [route.page, route.id, route.query, navigate],
  );
}

export function defineWebExtension<T extends ExtensionWeb>(web: T): T {
  if (web.locales) {
    try { validateLocalePack(web.locales); }
    catch (error) {
      console.warn('Invalid extension language pack',error);
      return {...web,locales:undefined};
    }
  }
  return web;
}

export function useExtensionState<T>(name: string): T | undefined {
  const {state} = useDashboard();
  return state.extensions?.[name] ?? undefined;
}
export {AgentAvatar} from './components/Logo';
export {PageHeader} from './pages/PageHeader';
