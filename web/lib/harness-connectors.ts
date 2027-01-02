import type { Tone } from '../format';
import type { ConnectorId, Space } from '../types';

const TONE_ORDER: Tone[] = ['bad', 'warn', 'info', 'ok', 'muted'];

/** Filter bundled harness web entries to those the server reports as loaded; falls back to all when `loaded` is absent. */
export function filterLoadedHarnesses<W>(
  entries: readonly [string, W][],
  loaded?: readonly { id: string }[],
): [string, W][] {
  if (!Array.isArray(loaded)) return [...entries];
  const ids = new Set(loaded.map(h => h.id));
  return entries.filter(([id]) => ids.has(id));
}

/** Collect connector IDs declared by the given harness web entries. */
export function collectHarnessConnectorIds(
  entries: readonly (readonly [string, { connectors?: Record<string, unknown> }])[],
): Set<string> {
  const ids = new Set<string>();
  for (const [, web] of entries) {
    for (const id of Object.keys(web.connectors || {})) ids.add(id);
  }
  return ids;
}

/** Split a space's connectors into harness-owned account connectors (on private) vs scene connectors. */
export function partitionSpaceConnectors(
  space: Pick<Space, 'kind' | 'connectors'>,
  harnessConnectorIds: ReadonlySet<string>,
): { sceneConnectors: ConnectorId[]; harnessConnectors: ConnectorId[] } {
  if (space.kind !== 'private') {
    return { sceneConnectors: [...space.connectors], harnessConnectors: [] };
  }
  const sceneConnectors: ConnectorId[] = [];
  const harnessConnectors: ConnectorId[] = [];
  for (const id of space.connectors) {
    if (harnessConnectorIds.has(id)) harnessConnectors.push(id);
    else sceneConnectors.push(id);
  }
  return { sceneConnectors, harnessConnectors };
}

/** Compute worst health tone across a space's connectors, optionally excluding a subset (e.g. harness connectors). */
export function worstConnectorTone(
  connectors: readonly ConnectorId[],
  toneOf: (connector: ConnectorId) => Tone,
  exclude?: ReadonlySet<string>,
): Tone {
  let worst: Tone = 'muted';
  let worstIdx = TONE_ORDER.indexOf(worst);
  for (const c of connectors) {
    if (exclude?.has(c)) continue;
    const tone = toneOf(c);
    const idx = TONE_ORDER.indexOf(tone);
    if (idx >= 0 && idx < worstIdx) {
      worst = tone;
      worstIdx = idx;
    }
  }
  return worst;
}

/** Destination route when clicking a connector health problem from Overview. */
export function connectorProblemRoute(
  space: Pick<Space, 'id' | 'kind'>,
  connector: ConnectorId,
  harnessConnectorIds: ReadonlySet<string>,
): string {
  if (space.kind === 'private' && harnessConnectorIds.has(connector)) {
    return 'settings/models';
  }
  return `scene/${encodeURIComponent(space.id)}`;
}
