// Unified task authorization envelope, capability policy evaluation, and live DB TOCTOU re-verification.
// Replaces duplicated worker_tokens/tasks/membership/credential checks across broker routes, tools and channels.
import {db, credential, hash} from '../store.ts';
import {t as tr} from '../i18n/server.ts';
import {remoteWorker} from '../tasks/placement-provider.ts';
import {teamContext, type TeamContext} from '../team/context.ts';
import {requireCurrentMembership} from '../team/policy.ts';
import {requireWebTaskAccess} from '../auth/web-task.ts';
import {requireConnection} from './connections.ts';
import {
 effectiveTask,
 isDashboardOwner,
 ownerSpoke,
 requestSource,
 taskAuthority,
 taskOrigin,
 type RequestSource,
 type TaskAuthority,
} from './authority.ts';
import {
 activeCliTier,
 fromHook,
 globalGroupAllowed,
 isSupervisor,
 ownerPrivateSeat,
 taskAudience,
 type Audience,
 type CliTier,
} from './who.ts';
import {CAPABILITIES, can} from './policy.ts';

export type PrincipalKind = 'owner' | 'member' | 'cli' | 'hook' | 'system';

export type Principal = Readonly<{
 kind: PrincipalKind;
 id: string | null;
 audience: Audience;
 isOwner: boolean;
 isPrivateSeat: boolean;
 cliTier: CliTier | null;
 platform: string | null;
 appId: string | null;
 senderId: string | null;
 senderType: string | null;
}>;

export type TaskEnvelopeFlags = Readonly<{
 approved: boolean;
 delegated: boolean;
 globalGroup: boolean;
 isPrivate: boolean;
 isTest: boolean;
 fromHook: boolean;
 fromCli: boolean;
 sharedThread: boolean;
 transferred: boolean;
 overheard: boolean;
 hasConnectionGrant: boolean;
}>;

export type TaskEnvelope = Readonly<{
 taskId: string;
 spaceId: string;
 configSpace: string | null;
 sessionKey: string | null;
 mode: string;
 status: string;
 attempts: number;
 source: RequestSource;
 authority: TaskAuthority;
 principal: Principal;
 team: TeamContext;
 chatId: string | null;
 connectionGrantId: string | null;
 flags: TaskEnvelopeFlags;
 origin: Record<string, any>;
}>;

export type PolicyDecision = Readonly<{
 effect: 'allow' | 'approve' | 'deny';
 reason?: string;
 code?: string;
}>;

export type CredentialExpectation = {
 space: string;
 kind: string;
 appId?: string;
 revision?: number | string;
};

type WorkerToken = {token:string; task_id:string; space_id:string; expires:number};

export type ReverifyInput = {
 /** Stored worker_tokens.token value (e.g. w.token). */
 token?: string;
 /** Raw Authorization / x-api-key header value (sha256-hashed before lookup). */
 rawToken?: string;
 /** Task ID to reload (required when neither token nor rawToken is supplied). */
 taskId?: string;
 expectedSpaceId?: string;
 expectedAttempts?: number;
 expectedOrigin?: string;
 expectedSessionKey?: string | null;
 requireRunning?: boolean;
 requireOwner?: boolean;
 requirePrivateSeat?: boolean;
 requireCredential?: CredentialExpectation;
};

export type ReverifyOptions = {
 /** Allow stopped statuses ('cancelled' | 'paused' | 'blocked') for checkpoint/preSerialization. */
 allowCheckpoint?: boolean;
 /** Match broker/context lifecycle rules (reject only cancelled/paused/blocked unless remote/web/connection). */
 brokerLifecycleStatus?: boolean;
 /** Explicit allowed task statuses (e.g. ['blocked'] for task-authorization callback resume). */
 allowedStatuses?: readonly string[];
 /** Enforce privateOriginAllowed: 'strict' (broker default), 'chat' (chat-origin private tasks), or false. */
 checkPrivateOrigin?: 'strict' | 'chat' | false;
 /** HTTP status when worker token is missing/expired. Default: 401. */
 tokenStatus?: number;
 /** HTTP status when task status/space/attempts/origin drifted. Default: 403. */
 conflictStatus?: number;
 /** Mark conflict/liveness errors retrySafe (used by gitremote / recorded writes). */
 retrySafe?: boolean;
};

export type VerifiedWorker = {
 token?: string;
 task_id: string;
 space_id: string;
 expires?: number;
 task: any;
 rawTask: any;
 envelope: TaskEnvelope;
 team: TeamContext;
};

export type ReverifySafeResult =
 | {ok: true; worker: VerifiedWorker; envelope: TaskEnvelope}
 | {ok: false; statusCode: number; code: string; error: string};

const STOPPED_STATUSES = new Set(['cancelled', 'paused', 'blocked']);

function policyError(message: string, statusCode: number, code: string, retrySafe = false) {
 return Object.assign(new Error(message), {statusCode, code, ...(retrySafe ? {retrySafe: true} : {})});
}

function parseStrictOrigin(raw: any): Record<string, any> | null {
 if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
 if (typeof raw !== 'string') return raw == null ? {} : null;
 const trimmed = raw.trim();
 if (!trimmed) return {};
 try {
  const parsed = JSON.parse(trimmed);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
 } catch {
  return null;
 }
}

/** Opaque revision digest of a sealed credential row in DB (changes on every saveCredential). */
export function credentialRevision(space: string, kind: string): string {
 const row: any = db.prepare('SELECT value, updated FROM credentials WHERE space_id=? AND kind=?').get(space, kind);
 return row ? hash(`${row.updated}\0${row.value}`) : '';
}

/** A private-space task started from a chat app still needs the global/supervisor permission it was started under. */
export function privateOriginAllowed(origin: any): boolean {
 const space = String(origin?.configSpace || '').trim();
 const platform = String(origin?.platform || '').trim();
 if (!space || !platform) return false;
 const c = credential(space, platform);
 const appId = String(c?.appId || '').trim();
 if (!c?.enabled || !appId || (origin.appId && String(origin.appId) !== appId)) return false;
 if (origin.globalGroup) {
  return globalGroupAllowed(space, platform, c, origin.chatId);
 }
 return Boolean(
  origin.isPrivate
  && isSupervisor(space, platform, appId)
  && c.ownerId && c.privateChatId
  && String(origin.senderId || '') === String(c.ownerId)
  && String(origin.chatId || '') === String(c.privateChatId),
 );
}

// Reuse the statement, never its result. A cancelled task or a revoked token
// must take effect even within an existing request.
const liveWorker = db.prepare(`
 SELECT w.space_id AS tokenSpace, w.expires AS tokenExpiry, t.*
 FROM worker_tokens w JOIN tasks t ON t.id=w.task_id
 WHERE w.token=? AND w.expires>?`);

/** Normalizes a task row's dispersed origin JSON + authority predicates into a single immutable TaskEnvelope. */
export function envelopeOf(task: any): TaskEnvelope {
 const o = taskOrigin(task);
 const team = teamContext(task);
 const {source,authority}=team;
 const audience = taskAudience(task);
 const isOwner = ownerSpoke(task);
 const isPrivateSeat = ownerPrivateSeat(task);

 let cliTier: CliTier | null = null;
 if (o.cli || o.cliUser) {
  try {
   cliTier = o.cliUser ? activeCliTier(String(o.cliUser)) : null;
  } catch {
   // CLI support is optional. With no live account the tier is unknown.
   cliTier = null;
  }
 }

 const kind: PrincipalKind = isOwner
  ? 'owner'
  : source === 'hook'
   ? 'hook'
   : source === 'cli'
    ? 'cli'
    : source === 'system'
     ? 'system'
     : 'member';

 const principalId = team.userId
  ?? (o.cliUser ? String(o.cliUser) : null)
  ?? (o.senderId ? String(o.senderId) : null);

 const principal: Principal = Object.freeze({
  kind,
  id: principalId,
  audience,
  isOwner,
  isPrivateSeat,
  cliTier,
  platform: typeof o.platform === 'string' && o.platform ? o.platform : null,
  appId: typeof o.appId === 'string' && o.appId ? o.appId : null,
  senderId: typeof o.senderId === 'string' && o.senderId ? o.senderId : null,
  senderType: typeof o.senderType === 'string' && o.senderType ? o.senderType : null,
 });

 const flags: TaskEnvelopeFlags = Object.freeze({
  approved: Boolean(task?.approved),
  delegated: Boolean(o.delegated) || authority === 'delegated',
  globalGroup: Boolean(o.globalGroup),
  isPrivate: Boolean(o.isPrivate),
  isTest: Boolean(o.test),
  fromHook: fromHook(o),
  fromCli: Boolean(o.cli),
  sharedThread: Boolean(o.sharedThread),
  transferred: Boolean(o.transferred),
  overheard: source === 'overheard',
  hasConnectionGrant: o.connectionGrantId !== undefined,
 });

 return Object.freeze({
  taskId: String(task?.id || ''),
  spaceId: String(task?.space_id || ''),
  configSpace: typeof o.configSpace === 'string' && o.configSpace ? o.configSpace : null,
  sessionKey: task?.session_key != null ? String(task.session_key) : null,
  mode: String(task?.mode || ''),
  status: String(task?.status || ''),
  attempts: Number(task?.attempts || 0),
  source,
  authority,
  principal,
  team,
  chatId: typeof o.chatId === 'string' && o.chatId ? o.chatId : null,
  connectionGrantId: typeof o.connectionGrantId === 'string' && o.connectionGrantId ? o.connectionGrantId : null,
  flags,
  origin: Object.freeze({...o}),
 });
}

/** Evaluates a task against a named capability (wrapping `can()`) and returns a structured PolicyDecision. */
export function authorizeTask(task: any, action: string, resource: Record<string, any> = {}): PolicyDecision {
 if (!task || typeof action !== 'string' || !action) {
  return Object.freeze({effect: 'deny', reason: tr('Invalid authorization target.', '无效的权限检查对象'), code: 'INVALID_POLICY_TARGET'});
 }
 if (!parseStrictOrigin(task.origin)) {
  return Object.freeze({effect:'deny', reason:tr('Invalid task origin.', '任务来源无效'), code:'INVALID_ORIGIN'});
 }
 const effective = effectiveTask(task);
 if (!Object.hasOwn(CAPABILITIES, action)) {
  return Object.freeze({effect: 'deny', reason: tr('Unknown capability: {action}', '未知权限：{action}', {action}), code: 'UNKNOWN_CAPABILITY'});
 }
 const denied = can(effective, action, resource);
 if (denied) {
  return Object.freeze({effect: 'deny', reason: denied, code: 'POLICY_DENIED'});
 }
 const needsApproval = typeof resource.approvalGate === 'function'
  ? Boolean(resource.approvalGate(envelopeOf(effective)))
  : Boolean(resource.requiresApproval);
 if (needsApproval) {
  return Object.freeze({
   effect: 'approve',
   reason: typeof resource.approvalReason === 'string' ? resource.approvalReason : tr('Owner approval is required.', '需要本人批准后执行'),
   code: 'APPROVAL_REQUIRED',
  });
 }
 return Object.freeze({effect: 'allow'});
}

/**
 * Reloads live `tasks` and `worker_tokens` from DB and re-verifies token expiry, task status,
 * attempt/space/origin drift, connection grants, team membership, web access, private-space
 * supervisor binding, owner identity, private seat, and credential consistency.
 */
export function reverifyTask(input: ReverifyInput, opts: ReverifyOptions = {}): VerifiedWorker {
 const tokenStatus = opts.tokenStatus ?? 401;
 const conflictStatus = opts.conflictStatus ?? 403;
 const retrySafe = Boolean(opts.retrySafe);
 const allowCheckpoint = Boolean(opts.allowCheckpoint);

 let tokenRow: WorkerToken | undefined;
 let live: any = null;

 if (input.rawToken !== undefined || input.token !== undefined) {
  const token = input.rawToken !== undefined
   ? (input.rawToken ? hash(String(input.rawToken)) : '')
   : String(input.token || '');
  const row = token && liveWorker.get(token,Date.now());
  if (!row || (input.token !== undefined && token !== input.token)) {
   throw policyError(tr('Invalid worker authorization.', '无效执行授权'), tokenStatus, 'TOKEN_INVALID', retrySafe);
  }
  const {tokenSpace,tokenExpiry,...task} = row;
  live = task;
  tokenRow = {token,task_id:String(task.id),space_id:String(tokenSpace),expires:Number(tokenExpiry)};
 } else {
  const taskId = String(input.taskId || '').trim();
  if (!taskId) {
   throw policyError(tr('Task stopped.', '任务已停止'), conflictStatus, 'TASK_MISSING', retrySafe);
  }
  live = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) ?? null;
 }

 if (tokenRow) {
  if (input.taskId && tokenRow.task_id !== input.taskId) {
   throw policyError(tr('The task or its authorization has changed.', '任务或执行授权已变更。'), conflictStatus, 'TASK_CHANGED', retrySafe);
  }
  if (tokenRow.space_id !== live.space_id) {
   throw policyError(tr('The task or its authorization has changed.', '任务或执行授权已变更。'), conflictStatus, 'SPACE_CHANGED', retrySafe);
  }
 }

 if (!live) {
  throw policyError(tr('Task stopped.', '任务已停止'), conflictStatus, 'TASK_STOPPED', retrySafe);
 }

 const allowed = opts.allowedStatuses;
 const running = live.status === 'running';
 const requireRunning = input.requireRunning ?? (!allowed && !opts.brokerLifecycleStatus && !allowCheckpoint);
 if ((requireRunning && !running) || (allowed ? !allowed.includes(live.status) :
     (!running && remoteWorker(live.container)) || (!allowCheckpoint && STOPPED_STATUSES.has(live.status)))) {
  throw policyError(tr('Task stopped.', '任务已停止'), conflictStatus, 'TASK_STOPPED', retrySafe);
 }

 // Drift verification (space_id, attempts, origin, session_key)
 if (input.expectedSpaceId !== undefined && live.space_id !== input.expectedSpaceId) {
  throw policyError(tr('The task workspace has changed.', '任务所属空间已变更。'), conflictStatus, 'SPACE_CHANGED', retrySafe);
 }
 if (input.expectedAttempts !== undefined && Number(live.attempts) !== input.expectedAttempts) {
  throw policyError(tr('The task or its authorization has changed.', '任务或执行授权已变更。'), conflictStatus, 'ATTEMPT_MISMATCH', retrySafe);
 }
 if (input.expectedOrigin !== undefined && live.origin !== input.expectedOrigin) {
  throw policyError(tr('The task or its authorization has changed.', '任务或执行授权已变更。'), conflictStatus, 'TASK_CHANGED', retrySafe);
 }
 if (input.expectedSessionKey !== undefined && live.session_key !== input.expectedSessionKey) {
  throw policyError(tr('The task or its authorization has changed.', '任务或执行授权已变更。'), conflictStatus, 'TASK_CHANGED', retrySafe);
 }

 const origin = parseStrictOrigin(live.origin);
 if (!origin) {
  throw policyError(tr('Invalid task origin.', '任务来源无效'), 403, 'INVALID_ORIGIN');
 }

 // Scoped connection, team membership, web task, and private-space supervisor rechecks
 if (origin.connectionGrantId !== undefined && live.status !== 'running' && !opts.allowedStatuses) {
  throw policyError(tr('Connection task stopped.', '连接任务已停止。'), 403, 'CONNECTION_TASK_STOPPED');
 }
 requireConnection(live, origin);
 requireCurrentMembership(live, origin);
 if (origin.platform === 'web') {
  requireWebTaskAccess(live, origin);
  if (!opts.allowedStatuses && live.status !== 'running') {
   throw policyError(tr('Web task stopped.', '网页任务已停止'), 403, 'TASK_STOPPED');
  }
 } else if (opts.checkPrivateOrigin !== false) {
  const shouldCheckPrivate = opts.checkPrivateOrigin === 'chat'
   ? Boolean(live.space_id === 'private' && origin.platform && origin.platform !== 'dashboard' && !fromHook(origin) && !origin.cli)
   : Boolean(live.space_id === 'private' && origin.platform !== 'dashboard' && !fromHook(origin));
  if (shouldCheckPrivate && !privateOriginAllowed(origin)) {
   throw policyError(
    tr('Global access for this conversation changed. Authorize the task again.', '此会话的全局权限已变更，请重新授权任务'),
    403,
    'GLOBAL_ACCESS_CHANGED',
   );
  }
 }

 // Optional live verification for owner-only actions
 if (input.requireOwner) {
  if (taskAuthority(live) !== 'owner' || origin.connectionGrantId !== undefined || (origin.platform === 'dashboard' && !isDashboardOwner(origin))) {
   throw policyError(tr('Only an authorized owner task may perform this operation.', '只有本人发起的已授权任务可以执行此操作'), 403, 'OWNER_REQUIRED');
  }
  if (requestSource(live) === 'cli' && activeCliTier(origin.cliUser) !== 'owner') {
   throw policyError(tr('The owner account is no longer active.', '本人账号已停用。'), 403, 'OWNER_ACCOUNT_DISABLED');
  }
  if (requestSource(live) === 'chat') {
   const c = origin.configSpace && origin.platform ? credential(origin.configSpace, origin.platform) : null;
   if (!c?.enabled || !origin.senderId || c.ownerId !== origin.senderId || c.appId !== origin.appId || (live.space_id === 'private' && !privateOriginAllowed(origin))) {
    throw policyError(tr('The conversation owner or connection has changed.', '会话本人身份或连接已变更。'), 403, 'OWNER_IDENTITY_CHANGED');
   }
  }
 }

 if (input.requirePrivateSeat && !ownerPrivateSeat(live)) {
  throw policyError(tr('This operation requires the owner private seat.', '此操作仅限本人私聊/看板/本人命令行执行'), 403, 'PRIVATE_SEAT_REQUIRED');
 }

 // Optional live credential consistency check
 if (input.requireCredential) {
  const {space, kind, appId, revision} = input.requireCredential;
  const c = space && kind ? credential(space, kind) : null;
  const liveAppId = String(c?.appId || '').trim();
  if (!c?.enabled) {
   throw policyError(tr('Channel credential is disabled or missing.', '渠道凭据已停用或不存在'), 403, 'CREDENTIAL_CHANGED');
  }
  if (appId !== undefined && (!liveAppId || liveAppId !== String(appId).trim())) {
   throw policyError(tr('Channel credential appId changed.', '渠道凭据应用标识已变更'), 403, 'CREDENTIAL_CHANGED');
  }
  if (revision !== undefined) {
   if (typeof revision === 'number') {
    if (Number(c.revision) !== revision) {
     throw policyError(tr('Channel credential revision changed.', '渠道凭据版本已变更'), 403, 'CREDENTIAL_CHANGED');
    }
   } else if (credentialRevision(space, kind) !== revision && String(c.revision ?? '') !== revision) {
    throw policyError(tr('Channel credential revision changed.', '渠道凭据版本已变更'), 403, 'CREDENTIAL_CHANGED');
   }
  }
 }

 const task = effectiveTask(live);
 const envelope = envelopeOf(task);
 return {
  ...(tokenRow ? tokenRow : {}),
  task_id: tokenRow?.task_id ?? String(task.id),
  space_id: tokenRow?.space_id ?? String(task.space_id),
  task,
  rawTask: live,
  envelope,
  team: envelope.team,
 };
}

/** Fail-closed wrapper around `reverifyTask`: never throws, returns a discriminated result. */
export function reverifyTaskSafe(input: ReverifyInput, opts?: ReverifyOptions): ReverifySafeResult {
 try {
  const worker = reverifyTask(input, opts);
  return {ok: true, worker, envelope: worker.envelope};
 } catch (err: any) {
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 403;
  const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'REVERIFY_FAILED';
  const error = String(err?.message || tr('Task authorization verification failed.', '任务权限复核失败'));
  return {ok: false, statusCode, code, error};
 }
}
