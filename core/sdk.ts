// The Herald SDK: the only part of the core that extensions, harnesses and channels import. Everything here is a stable
// surface; anything not exported here is internal and may change without notice. `scripts/check` refuses a component
// that reaches past it.
//
//   import {defineExtension, db, can, enqueue} from '../../core/sdk.ts';

// ---- definitions
import {timingSafeEqual} from 'node:crypto';
import type {HeraldExtension} from './extensions.ts';
import type {Harness} from './harness.ts';
export type {HeraldExtension, Worker, PromptTask, Setting, ExtensionTool, McpTool, BrokerContext, CliContext, OwnerAction, FriendOp, UploadTarget} from './extensions.ts';
export type {Harness, HarnessField, Role} from './harness.ts';
/** An extension's index.ts: `export default defineExtension({...})` (spec: docs/en/extensions.md). */
export const defineExtension = (e: HeraldExtension) => e;
/** A harness's harness.ts: `export default defineHarness({...})` (spec: docs/en/harnesses.md). */
export const defineHarness = (h: Harness) => h;

/** Constant-time comparison of two strings or buffers (false when the lengths differ). For signatures and tokens. */
export function safeEqual(a: string | Buffer, b: string | Buffer) {
 const x = Buffer.from(a);
 const y = Buffer.from(b);
 return x.length === y.length && timingSafeEqual(x, y);
}

// ---- data: database, settings, sealed credentials, events, time
export {db, root, seal, unseal, hash, getSetting, setSetting, credential, saveCredential, event, now, monthKey, monthStart, getSpace, listSpaces, collabSettings} from './store.ts';
export {defineChoiceKind, type ChoiceKind, type ChoiceState} from './conversation/choices.ts';
export {AGENT, OWNER, OWNER_FULL, TZ, TZ_LABEL, profile, profileEnv, localTime, tzOffset, formatMoney} from './profile.mjs';

// ---- permissions (core/access): who asks, where data may flow, what a task may do, single approvals
export {can, must, authorizedWork, ownerSpoke, ownerSeat, ownerReleased, disclosable, taint, delegatedTask, memberConfig, memberWork, ownerOverview, taskAudience, tierOf, hookOrigin, fromHook, readableScopes, writableScopes, requireApproval, fingerprint, grantCovers, grantWrite} from './access/index.ts';
export type {Audience, CliTier} from './access/index.ts';

// ---- tasks, messages, knowledge, files
export {recorded} from './tasks/operations.ts';
export {taskCreate, kick, brokerURL} from './tasks/scheduler.ts';
export {enqueue, ownerDestination, notifyOwner, tokenStats} from './conversation/collab.ts';
/** enqueue(…, {rich}): the same message in structured form, shown as a card where the channel can (people only). */
export type {RichMessage} from './channel.ts';
export {receiptReminder} from './conversation/conversation.ts';
export {ownerInbox, changedBy} from './broker/desk.ts';
export {secret} from './broker/secrets.ts';
export {redact} from './broker/ops.ts';
/** Runs a registered extension tool (with its own fences), e.g. one extension's hook calling its own tool. */
export {runExtensionTool} from './extensions.ts';
export {kbWrite} from './knowledge/kb.ts';
export {workspaceOf, sessionHome, ensureDirIn, readFileIn, writeFileIn} from './container/files.ts';

// ---- harness helpers (model relays)
export {keyRefused, clearHarnessDown, harnessOf, mainHarness} from './harness.ts';

// ---- prompts (for harness drivers on the host; runners in containers import /opt/worker/prompts/index.mjs)
export {systemFor, sessionSystem, lineDiff, updateNote} from '../prompts/index.mjs';

// ---- CLI friends (channels/cli): who a CLI task is for, the SSH machines a friend lent
export {cliUserOf, guestForwards} from '../channels/cli/guest.ts';
/** This kernel's version (package.json); a component's manifest states the range it needs in `herald`. */
export {HERALD_VERSION, satisfies} from './version.ts';

// ---- added for components (channels, harnesses and extensions import only the SDK)
export {defineCapabilities, ownerAsked, taskOrigin} from './access/index.ts';
export {sceneWith} from './api/connections.ts';
export {defineChannel, refused} from './channel.ts';
export type {Channel, ChannelContext, Received} from './channel.ts';
export type {Capability} from './access/policy.ts';
export {attachmentsFor, openFileIn, taskRoots} from './container/files.ts';
export {EARLIER_MS, earlierMessages} from './conversation/attachments.ts';
export {choiceKind, choiceState, choicesOf} from './conversation/choices.ts';
export type {Choice} from './conversation/choices.ts';
export {isOwnerDestination, record, registerChat} from './conversation/collab.ts';
export type {Inbound} from './conversation/collab.ts';
export {restartConnectors, redrawSent} from './conversation/connectors.ts';
export {localIso} from './profile.mjs';
