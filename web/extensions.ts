// Dashboard components of extensions (extensions/<name>/web/index.tsx, see docs/en/extensions.md), collected at build time.
// Only extensions the server reports as loaded (state.extensions) are shown, so a built-in but disabled extension stays hidden.

import type { ComponentType } from 'react';
import type { AppState, ConnectorId } from './types';

/** What an extension's web/index.tsx exports. Connector components get the scene id; ids match the server's `connectors`. */
export interface ExtensionWeb {
  connectors?: Record<string, ComponentType<{ space: string }>>;
  /** Rendered at the end of the 用量 page. */
  usage?: ComponentType;
  /** Rendered on the 系统 page, next to the service facts. */
  system?: ComponentType;
  /** Rendered in a task's detail, after its timeline (e.g. files the extension keeps for that task). */
  task?: ComponentType<{ taskId: string }>;
}

const modules = import.meta.glob<{ default?: ExtensionWeb } & ExtensionWeb>('../extensions/*/web/index.tsx', { eager: true });
const all: [string, ExtensionWeb][] = Object.entries(modules).map(([path, m]) => [path.split('/')[2], m.default || m]);
// Harnesses' and channels' web parts (harnesses/<id>/web/index.tsx, channels/<id>/web/index.tsx), same shape.
const harnessModules = import.meta.glob<{ default?: ExtensionWeb } & ExtensionWeb>(['../harnesses/*/web/index.tsx', '../channels/*/web/index.tsx'], { eager: true });
const harnessWeb: [string, ExtensionWeb][] = Object.entries(harnessModules).map(([path, m]) => [path.split('/')[2], m.default || m]);

/** Web parts of the extensions the server has loaded. */
export function loadedExtensions(state: AppState): [string, ExtensionWeb][] {
  const names = state.extensions || {};
  return all.filter(([name]) => Object.hasOwn(names, name));
}

export function extensionConnector(state: AppState, connector: ConnectorId) {
  for (const [, web] of loadedExtensions(state)) if (web.connectors?.[connector]) return web.connectors[connector];
  for (const [, web] of harnessWeb) if (web.connectors?.[connector]) return web.connectors[connector];
  return null;
}
