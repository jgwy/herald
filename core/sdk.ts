// The Herald SDK: the only part of the core that extensions, harnesses and channels import. Everything here is a stable
// surface; anything not exported here is internal and may change without notice. `scripts/check` refuses a component
// that reaches past it.
//
//   import {defineExtension, db, can, enqueue, parseBody, z} from '../../core/sdk.ts';

// ---- localization
export {t, getLocale, withLocale, translate, createTranslator, extensionText, localeForOrigin, localeForUser, localeForTask, localeForSpace, defaultLocale} from './i18n/server.ts';
export {validateLocalePack} from './i18n/shared.ts';
export type {Locale, LocalePack, Catalog, Params} from './i18n/shared.ts';

// ---- definitions
export {defineExtension} from './sdk/extension.ts';
export {defineHarness} from './sdk/harness.ts';
export type {HeraldExtension, Worker, PromptTask, Setting, ExtensionTool, McpTool, BrokerContext, CliContext, OwnerAction, CliUserOp, FriendOp, UploadTarget, PluginMigration, AuthProvider, ChatCommand, CoreEvent, TaskRoleMeta, PluginSchedule,
 AuthProviderContext, ExternalIdentity, AuthorizationResource, InboundContext, InboundResult,
 ConnectorDef, ExtensionMcpServer, ExtensionContext, ExtensionManifest, TaskEvent, TaskStatus} from './sdk/extension.ts';
export type {Harness, HarnessField, Role} from './sdk/harness.ts';

// ---- validation
export {z, parseBody} from './sdk/validate.ts';

// ---- data: database, settings, sealed credentials, events, time, files
export {safeEqual, db, root, INSTANCE_TAG, instanceShmDir, listeners, seal, unseal, hash, getSetting, setSetting, getUserMeta, setUserMeta, credential, saveCredential, event, now, monthKey, monthStart, getSpace, listSpaces, collabSettings} from './sdk/data.ts';
export {AGENT, ORG, TAGLINE, resolvedAgentName, OWNER, OWNER_FULL, TZ, TZ_LABEL, MODE, IS_TEAM, ADMINS, HERALD_PORT, HERALD_ETC_DIR, profile, profileEnv, localTime, localIso, tzOffset, formatMoney} from './sdk/data.ts';
export {kbWrite, workspaceOf, sessionHome, ensureDirIn, readFileIn, writeFileIn, attachmentsFor, openFileIn, taskRoots} from './sdk/data.ts';

// ---- auth: actor resolution, team RBAC guards, auth providers
export {taskAuthorization, getActor, setActor, requireRole, requireFullOwner, requireSpaceAccess, requireTaskAccess, spacesForUser, readableSpaces, writableSpaces, taskVisibility, normalizeRole, isTeamMode, dashboardInitialized, personalOnboarded, personalOnboardingComplete, completePersonalOnboarding, isAdminId, authProviders, publicAuthProviders, pluginAuthorize} from './sdk/auth.ts';
export type {Actor, ActorRole, TaskAuthorizationWait} from './sdk/auth.ts';

// ---- permissions (core/access): who asks, where data may flow, what a task may do, single approvals
export {can, must, authorizedWork, taskAuthority, requestSource, ownerSpoke, ownerApproved, ownerSeat, ownerPrivateSeat, ownerReleased, disclosable, taint, delegatedTask, memberConfig, ownerOverview, taskAudience, tierOf, hookOrigin, fromHook, readableScopes, writableScopes, requireApproval, fingerprint, grantCovers, grantWrite, defineCapabilities, ownerAsked, ownerAlias, taskOrigin} from './sdk/access.ts';
export type {Audience, CliTier, RequestSource, TaskAuthority, Capability} from './sdk/access.ts';
export {envelopeOf, authorizeTask, reverifyTask, reverifyTaskSafe} from './access/policy-engine.ts';
export type {Principal, TaskEnvelope, PolicyDecision, VerifiedWorker, ReverifyInput, ReverifyOptions, ReverifySafeResult} from './access/policy-engine.ts';

// ---- messaging: channels, outbound queue, inbound flush, choices, history
export {enqueue, ownerDestination, notifyOwner, tokenStats, isOwnerDestination, record, registerChat, defineChannel, channelSetup, supportsCard, parseCardValues, channelOf, channelTool, refused, receiptReminder, restartConnectors, closeCards, type CardCloseState, type CloseCardsTarget, type CloseCardsResult, redrawSent, flushInbound, EARLIER_MS, earlierMessages, defineChoiceKind, choiceKind, choiceState, choicesOf} from './sdk/messaging.ts';
export type {Inbound, Channel, ChannelSetupTarget, ChannelContext, Received, RichMessage, ChannelHooks, ChannelEvent, CardSubmission, CardForm, CardFeature, CardField, TimelineItem, Choice, ChoiceKind, ChoiceState} from './sdk/messaging.ts';

// ---- runtime: tasks, broker, secrets, prompts, CLI, kernel events
export {workerExecArgs, recorded, taskCreate, kick, brokerURL, ownerInbox, changedBy, secret, redact, runExtensionTool, emitCoreEvent, runtimeFacts, extensionRouteTask, extensionSelectHarness, runPluginMigrations, registerTaskRole, taskRoleMeta, taskRoles, sceneWith, systemFor, sessionSystem, lineDiff, updateNote, cliUserOf, guestForwards, HERALD_VERSION, satisfies} from './sdk/runtime.ts';

// ---- harness helpers (model relays)
export {
 keyRefused, clearHarnessDown, harnessOf, mainHarness, pickHarness, harnessModel, roleEffort, harnessOrder, isKnownRole, setLimited,
 createModelRelay, validateUpstreamBaseUrl, resolveUpstreamUrl, detectProtocol, extractUsageFromEvent,
 keyRing, parseKeys, isKeyExhausted,
 type RelayProtocol, type RelayUsage, type RelayConfig, type BudgetLimit, type ModelRelayOptions,
} from './sdk/harness.ts';

// ---- versioned contracts between installed extensions
export {defineService, getService, requireService, listServices, type ExtensionService} from './sdk/services.ts';

// ---- team context, scoped collaboration, execution profiles and SDK compatibility
export {teamContext, teamPolicy, saveTeamPolicy, currentChannelRecipient, channelMember, bindChannelMember, unbindChannelMember, actorForUserId, refreshActor, activeSkillActor, skillDestinations, managedSkillSpaces, validateSkillMarkdown, listPersonalSkills, readPersonalSkill, savePersonalSkill, removePersonalSkill, publishSpaceSkill, spaceSkillExists, effectiveCacheTtlMs, parseExecutionConfig, executionProviders, executionProfiles, executionCredentialKind, executionRelay, executionProfileStatus, webChat, teamTasks, hookLimits, FORMAT_VERSIONS, SDK_FEATURES, supportsSdk} from './sdk/team.ts';
export type {ExecutionUsage, ExecutionCandidate, ExecutionSelection, TeamContext, TeamPolicy, ChannelIdentity, SkillTask, CacheTtlContext, TaskRouteContext, TaskRoute, ExecutionConfig, ExecutionProfile, ExecutionProvider, WebChatThread, WebChatMessage, WebChatInput, WebChatDelivery, TeamTaskSummary, TaskQuery, WebTaskRequest, SdkFeature} from './sdk/team.ts';

// ---- owner decisions
export {decisions, type DecisionRef, type DecisionInput, type DecisionItem, type DecisionReceipt, type DecisionQuery} from './sdk/decisions.ts';

export {taskEvents, type TaskActivity, type TaskFact, type TaskEventQuery, type TaskEventPage} from './sdk/task-events.ts';
export {externalConnections, type ConnectionRef, type ConnectionGrant, type ConnectionRequest} from './sdk/connections.ts';

// ---- wide orthogonal primitives: isolated containers, scoped streaming proxy, namespaced KV store, structured audit
export {
 buildReadOnlyContainerArgs, runReadOnlyContainer,
 createScopedHttpProxy,
 createExtensionStore,
 recordExtensionAudit,
 type ReadOnlyContainerMount, type ReadOnlyContainerCommand, type ReadOnlyContainerResult, type ReadOnlyContainerRunner, type ReadOnlyContainerOptions,
 type ScopedProxyInspectContext, type ScopedProxyInspectResult, type ScopedProxyTicketSpec, type ScopedProxyTicketHandle, type ScopedHttpProxyOptions, type ScopedHttpProxyHandle,
 type ExtensionStoreEntry, type ExtensionStore,
 type ExtensionAuditOptions, type ExtensionAuditRecord,
} from './sdk/primitives.ts';

// Operator-selected placement for trusted container workers.
export type {WorkerPlacementProvider,WorkerPlacement,WorkerMount,WorkerNodeHealth} from './tasks/placement-provider.ts';
export type {StartLease} from './tasks/start-pool.ts';
export {startPool as createWorkerPool,WORKER_SLOT} from './tasks/start-pool.ts';
