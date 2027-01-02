// Shapes returned by the Herald control service. Fields marked optional may be missing on older servers.

/** Core connectors, plus any id an extension adds (server/extensions.ts). */
export type ConnectorId = 'claude' | 'feishu' | 'qq' | 'weixin' | 'gitlab' | (string & {});
export type SpaceKind = 'private' | 'shared' | 'company' | 'guest';
export type Platform = 'feishu' | 'qq' | null;

export interface Space {
  locale?: import('./i18n').Locale | null;
  webAdmission?: 'review' | 'delegated';
  id: string;
  name: string;
  kind: SpaceKind;
  platform: Platform;
  position: number;
  connectors: ConnectorId[];
  created?: string;
}

export interface ConnectionInfo {
  configured: boolean;
  enabled: boolean;
  updated?: string;
  status?: string;
  detail?: string;
  /** Card title for an extension's or a harness's connector. */
  label?: string;
  /** Shown as 待配置 (not just 未配置) while not configured. */
  required?: boolean;
  [extra: string]: any;
}

/** spaceId → connector → summary */
export type Connections = Record<string, Partial<Record<ConnectorId, ConnectionInfo>>>;

export type TaskStatus =
  | 'queued' | 'scheduled' | 'running' | 'complete' | 'blocked' | 'awaiting_approval' | 'paused' | 'cancelled' | string;

export interface Task {
  id: string;
  space_id: string;
  title: string;
  status: TaskStatus;
  mode: string;
  executor?: string;
  result?: string;
  error?: string;
  created: string;
  updated: string;
  next_wake?: string | null;
  attempts?: number;
  approved?: string | null;
  origin?: string;
  taint?: string;
  session_key?: string;
  usage?: string | null;
  /** Server-side kind: real work, overheard messages Herald spoke up on, overheard and silent, knowledge distillation, silent rounds. */
  category?: TaskCategory;
}

export type TaskCategory = 'task' | 'notable' | 'listen' | 'distill' | 'silent';

export interface EventRow {
  id: number;
  space_id: string | null;
  task_id: string | null;
  kind: string;
  message: string;
  created: string;
}

export interface CredentialRow {
  space_id: string;
  kind: string;
  updated: string;
}

export interface TaskFull extends Task {
  prompt: string;
  questions?: Question[];
}

export interface DocumentRow {
  id: string;
  space_id: string;
  title: string;
  source?: string;
  version: number;
  updated: string;
  path?: string;
  summary?: string;
}

export interface DocumentFull extends DocumentRow {
  body: string;
}

export interface DocumentVersion {
  id: string;
  version: number;
  title: string;
  body: string;
  source: string;
  created: string;
}

export interface Question {
  id: string;
  task_id: string;
  body: string;
  answer: string | null;
  created: string;
}

export interface UsageRow {
  provider: string;
  month: string;
  cost: number;
  reserved: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
}

export interface TokenStats {
  runs: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  total: number;
  cacheHitRate?: number | null;
  apiEquivalentUsd: number;
  maxContext: number;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  source: string;
}

export interface ClaudeLogin {
  phase: 'not_started' | 'starting' | 'waiting_for_login' | 'done' | 'failed' | string;
  url?: string;
  error?: string;
  /** When the helper started (server). */
  started?: string;
  /** When the owner clicked (client only). */
  clickedAt?: number;
}

export interface Execution {
  provider: string;
  login?: ClaudeLogin;
  claudeInstalled?: boolean;
  claudeVersion?: string;
  claudeAuthenticated?: boolean;
  authMethod?: string | null;
  subscriptionType?: string | null;
}

export interface Preferences {
  timezone?: string;
  briefTime?: string;
  dashboardCompleteNotice?: boolean;
  idleCompactMinutes?: number;
}

export interface Supervisor {
  spaceId: string;
  kind: string;
  appId: string;
}

export interface AppState {
  locale?: import('./i18n').Locale;
  actor?: { userId: string; role: 'owner' | 'admin' | 'member' | 'guest'; adminView?: boolean; writableSpaces: string[] };
  /** Chat platforms a company scene can be built on (loaded channels with scenes.primary). */
  platforms?: { id: string; label: string; description?: string }[];
  spaces: Space[];
  tasks: Task[];
  events: EventRow[];
  questions: Question[];
  credentials?: CredentialRow[];
  connections?: Connections | Record<string, { message?: string; updated?: string }>;
  documents?: DocumentRow[];
  usage?: UsageRow[];
  claudeTokens?: { day?: TokenStats; month?: TokenStats };
  usageSummary?: { day?: TokenStats; month?: TokenStats };
  collab?: { settings?: CollabSettings; pending?: number; chats?: number };
  skills?: Skill[];
  mcpCount?: number;
  execution?: Execution;
  /** Harnesses (server core/harness.ts harnessView): order, readiness, models and each one's own status. */
  harnesses?: { id: string; label: string; main: boolean; ready: boolean; reason: string | null; version?: string | null; status: Record<string, any> }[];
  supervisor?: Supervisor | null;
  preferences?: Preferences | null;
  snapshots?: string[];
  runtime?: { node?: string; started?: string; workerReady?: boolean; timezone?: string; larkVersion?: string | null };
  /** Loaded extensions → their state() (absent when none is loaded). */
  extensions?: Record<string, any>;
}

export interface CollabSettings {
  pollSeconds: number;
  maxParallel: number;
  botRepliesPerHour: number;
  contextMessages: number;
  rotateTokens: number;
  ackEmoji: string;
  qaEffort: string;
  workEffort: string;
  maxOutputTokens: number;
  compactMinutes?: number;
  compactMinTokens?: number;
  episodeMinutes?: number;
  aliases: string[];
  implicitReplies: boolean;
}

export interface CollabChat {
  app_id: string;
  chat_id: string;
  space_id: string;
  name: string;
  kind: string;
  member: number;
  polled: string | null;
  poll_error: string;
  last_message: string | null;
  messages: number;
}

export interface CollabCall {
  id: string;
  space_id: string;
  chat_id: string;
  chat_name: string | null;
  sender_name: string;
  sender_type: string;
  text: string;
  created: string;
  addressed: number;
  for_owner: number;
  implicit: number;
  task_id: string | null;
  handled: string | null;
  task_status: string | null;
  task_result: string | null;
}

export interface CollabAgent {
  app_id: string;
  open_id: string;
  name: string;
  kind: string;
  seen: string;
  messages: number;
}

export interface CollabData {
  settings: CollabSettings;
  chats: CollabChat[];
  calls: CollabCall[];
  agents: CollabAgent[];
  canWrite?: boolean;
}

export interface TaskTimeline {
  checkpoints: { id: number; executor: string; kind: string; text: string; created: string }[];
  outbox: { id: string; kind: string; status: string; error: string; body: string; created: string; sent?: string }[];
  operations: { id: string; tool: string; status: string; created: string }[];
}

export interface FileEntry {
  name: string;
  directory: boolean;
  size: number;
}

/** Non-secret part of a platform/GitLab config as returned by GET /api/config/:space/:kind. */
export interface ConfigView {
  /** Extras a channel adds to its connection view (core/channel.ts configView), e.g. Feishu's receive scopes. */
  [extra: string]: any;
  configured?: boolean;
  /** Names of the secret fields that hold a value (values are never returned). */
  saved?: string[];
  /** Suggested values when nothing is configured yet (GitLab). */
  defaults?: { baseUrl?: string; proxy?: string };
  enabled?: boolean;
  appId?: string;
  ownerId?: string;
  privateChatId?: string;
  listenChats?: string[];
  /** WeChat: people besides the owner who may talk to the bot. */
  allowFrom?: string[];
  supervisor?: boolean;
  baseUrl?: string;
  proxy?: string;
  /** feishu_login: the redirect URL the Feishu app must allow. */
  callbackUrl?: string;
  ownerName?: string;
}

