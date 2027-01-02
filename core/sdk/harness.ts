// SDK domain: harness definition, model relay engine, and relay state helpers.
import {ROLES, type Harness, type Role} from '../harness.ts';
export type {Harness, HarnessField, Role} from '../harness.ts';
/** A harness's harness.ts: `export default defineHarness({...})` (spec: docs/en/harnesses.md). */
export const defineHarness = (h: Harness) => h;
export {keyRefused, clearHarnessDown, harnessOf, mainHarness, pickHarness, harnessModel, roleEffort, harnessOrder} from '../harness.ts';
export {setLimited} from '../harness-state.ts';
export {
 createModelRelay,
 validateUpstreamBaseUrl,
 resolveUpstreamUrl,
 detectProtocol,
 extractUsageFromEvent,
 keyRing,
 parseKeys,
 isKeyExhausted,
 type RelayProtocol,
 type RelayUsage,
 type RelayConfig,
 type BudgetLimit,
 type ModelRelayOptions,
} from '../protocols/model-relay.ts';

/** Built-in roles plus valid role names registered by the deployment. */
export function isKnownRole(id: unknown): id is Role {
 return typeof id === 'string' && ROLES.includes(id);
}
