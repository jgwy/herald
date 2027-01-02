// The agent's Feishu tool (lark-cli as the bot, or as the owner where he authorised it): which scene's connection a
// task uses, how risky a command is, and the command itself. Who may run what is asked of core/access/policy.ts (lark.*).
//
// Entry points: larkTool (tool 'lark', one lark-cli command for a task) and larkRisk, used by channel.ts; larkSpaceOf.
import {t as tr} from '../../core/sdk.ts';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, event, getSetting, sessionHome, attachmentsFor, readFileIn, taskRoots, AGENT, OWNER, IS_TEAM, profile, authorizedWork, requestSource, ownerPrivateSeat, ownerReleased, ownerAlias, taint, must, reverifyTaskSafe} from '../../core/sdk.ts';
import {isP2P} from './feishu.ts';
import {larkDownload} from './lark.ts';
import {runLark} from './lark.ts';
import './capabilities.ts';
const failWith = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
// Matches core/access/who.ts isDashboardOwner (kept local to respect SDK-only imports).
const isDashboardOwner = (o: any): boolean => o?.platform === 'dashboard' && o.isOwner !== false && (!o.userId || o.userId === 'owner');

// ---------- the lark tool ----------

// Resolve a local Feishu connection or an explicit larkBorrow or scenes[].larkFrom mapping.
const LARK_BORROW: Record<string, string> = Object.fromEntries(
 ((profile as any).scenes || []).filter((s: any) => s?.id && s.larkFrom).map((s: any) => [s.id, s.larkFrom]),
);
export function larkSpaceOf(space: string) {
 if (credential(space, 'feishu')) return space;
 const to = {...LARK_BORROW, ...(getSetting('larkBorrow', {}) || {})}[space];
 return to && credential(to, 'feishu') ? to : space;
}
const readCommands = new Set([
 'skills list', 'skills read', 'im +messages-search', 'im +messages-mget', 'im +chat-list', 'im +chat-search', 'im +chat-messages-list',
 'im +threads-messages-list', 'im +chat-members-list', 'docs +fetch', 'drive +search', 'sheets +read', 'contact +search', 'calendar +agenda',
 'minutes +detail', 'minutes +search', 'vc +search', 'vc +detail', 'vc +recording', 'task +get-my-tasks', 'task +get-related-tasks', 'task +search',
]);
// lark-cli shortcuts declare their own risk level in --help; cache it per command.
const riskCache = new Map<string, string>();
// These domains can deliver messages, send invitations or assign work to real people. Other domains also expose
// notification-specific operations. Ordinary document, sheet and file edits keep their usual permission checks.
const communicationDomains = new Set(['im', 'mail', 'vc', 'calendar', 'approval', 'task']);
const communicationAction = /(?:^|[ .+_-])(?:messages?|notifications?|notify|send|share-to-chat|invite|urgent|remind|comments?|reply|repl(?:ies|ys)|reactions?|permissions?|members?|collaborators?)(?:$|[ .+_-])/i;
const localMailDrafts = new Set(['mail +draft-create', 'mail +draft-edit', 'mail +reply', 'mail +forward']);
const commandPart = /^\+?[a-z][a-z0-9_.-]*$/i;

/** The test run may read a messaging resource, inspect its help, or edit an unsent draft. */
export async function checkTestDelivery(space: string, raw: string[]) {
 const args = withoutIdentity(raw);
 const denied = () => failWith(tr('Test runs cannot send messages or notifications to Feishu chats, mailboxes, attendees, or task participants.','功能测试不向飞书聊天、邮箱、参会人或任务参与者发送消息和通知'), 403);
 if (args.at(-1) === '--help' && args.slice(0, -1).every(part => commandPart.test(part))) return;
 if (!commandPart.test(args[0] || '')) throw denied();
 if (args[0] === 'schema') return;
 const explicit = args.some(arg => /^--(?:[\w-]*(?:notif|remind)|confirm-send|schedule-send|send-at)/i.test(arg));
 if (explicit) throw denied();
 const parts = args.slice(0, args[1]?.startsWith('+') ? 2 : 3);
 if (!communicationDomains.has(args[0]) && !communicationAction.test(parts.join(' '))) return;
 if (!parts.every(part => commandPart.test(part))) throw denied();
 if (localMailDrafts.has(parts.join(' '))) return;
 // Inspect the command itself; values and flags supplied by the task cannot change its risk classification.
 if (await larkRisk(space, parts) !== 'read') throw denied();
}

export async function larkRisk(space: string, args: string[]) {
 if (args[0] === 'api') return String(args[1]).toUpperCase() === 'GET' ? 'read' : 'write';
 if (args[0] === 'schema' || args.includes('--help')) return 'read';
 const shortcut = args[1]?.startsWith('+');
 const key = args.slice(0, shortcut ? 2 : 3).join(' ');
 if (readCommands.has(args.slice(0, 2).join(' '))) return 'read';
 if (args[0] === 'wiki' && ['get', 'list'].includes(args[2])) return 'read';
 if (!riskCache.has(key)) {
  const r: any = await runLark(space, [...key.split(' '), '--help']).catch(() => null);
  const m = JSON.stringify(r || '').match(/Risk:\s*([\w-]+)/);
  // No declared risk: a plain API verb that only reads counts as a read.
  const guess = /\b(get|list|search|query|batch_query)\b/.test(key) && !shortcut ? 'read' : 'unknown';
  riskCache.set(key, m ? m[1] : guess);
 }
 return riskCache.get(key)!;
}
// Drop presentation noise from CLI JSON so tool results cost fewer tokens.
const noisy = new Set([
 'avatar', 'chat_app_link', 'message_app_link', 'sender_i18n_names', 'tenant_key', 'id_type', 'owner_id_type', 'message_position',
 'thread_message_position', '_notice', 'i18n_names', 'avatar_url', 'avatar_thumb', 'avatar_middle', 'avatar_big', 'share_link',
]);
const MAX_RESULT_CHARS = 60000;
const keepField = ([k, x]: [string, any]) => !noisy.has(k)
 && !(k === 'deleted' && x === false) && !(k === 'updated' && x === false) && !(Array.isArray(x) && x.length === 0 && k === 'reactions');
function compactLark(r: any) {
 const strip = (v: any): any => {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(keepField).map(([k, x]) => [k, strip(x)]));
  return v;
 };
 const out = strip(r), text = JSON.stringify(out);
 if (text.length > MAX_RESULT_CHARS) return {truncated: true, note: tr('Results truncated. Narrow the date range, chat or keywords, or use pagination.','结果过长已截断；请缩小范围（时间、群、关键词）或分页'), head: text.slice(0, MAX_RESULT_CHARS)};
 return out;
}
const safeName = (s: string) => s.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');

/** Download commands keep only the file name of every --output (the CLI saves into its own folder). Edits `dlArgs` in place. */
export function keepOutputName(dlArgs: string[]) {
 const out: string[] = [];
 for (let i = 0; i < dlArgs.length; i++) {
  const a = dlArgs[i];
  if (a === '--output' || a.startsWith('--output=')) {
   const inline = a.includes('=');
   const v = inline ? a.slice('--output='.length) : (i + 1 < dlArgs.length ? String(dlArgs[++i] || '') : '');
   const name = safeName(String(v).split(/[\\/]/).pop() ?? '');
   if (name && name !== '.' && name !== '..') out.push('--output', name);
   continue;
  }
  out.push(a);
 }
 dlArgs.splice(0, dlArgs.length, ...out);
}
/** Local files named by --file / --file=… / @/path: rewritten to staged copies' names in `dlArgs`; returns what to stage. */
function localInputs(task: any, dlArgs: string[]) {
 const inputs: {path: string, name: string}[] = [];
 for (let i = 0; i < dlArgs.length; i++) {
  const a = dlArgs[i];
  const isFlag = a === '--file' || a.startsWith('--file=');
  const v = a === '--file' ? dlArgs[i + 1] : a.startsWith('--file=') ? a.slice(7) : a.startsWith('@/') ? a.slice(1) : null;
  if (v == null) continue;
  const [f] = attachmentsFor(task, [v]);
  const name = `in-${inputs.length}-${safeName(String(f.name || 'file'))}`;
  inputs.push({path: f.path, name});
  if (a === '--file') dlArgs[i + 1] = name;
  else if (isFlag) dlArgs[i] = '--file=' + name;
  else dlArgs[i] = '@' + name;
 }
 return inputs;
}
/**
 * The control service picks the identity (`--as user` is appended below), so an `--as` the model copied from the lark
 * skills is dropped instead of refused.
 */
export function withoutIdentity(args: string[]) {
 const out: string[] = [];
 for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--as=')) continue;
  if (a !== '--as') {
   out.push(a);
   continue;
  }
  if (['user', 'bot', 'auto'].includes(args[i + 1])) i++;
 }
 return out;
}
/** Subcommands whose --token is a document/file token (docs +media-download/+media-preview, drive shortcuts), not a credential. */
export function fileTokenCommand(args: string[]) {
 const sub = args.slice(0, 2).join(' ');
 if (sub === 'docs +media-download' || sub === 'docs +media-preview') return true;
 return args[0] === 'drive' && String(args[1] || '').startsWith('+');
}
const CREDENTIAL_FLAG = /^--[\w-]*(secret|password|access-token|refresh-token|api-key)(=|$)/;
/**
 * Why the container may not pass flag `x` (flags the control service sets itself, credentials, or what only owner-approved
 * work / downloads may pass), or '' when it may. The refusal names the flag and the reason so the model can fix the call.
 */
export function argProblem(x: string, released: boolean, download: boolean, inputs: {name: string}[], fileToken: boolean) {
 const flag = x.split('=')[0];
 if (CREDENTIAL_FLAG.test(x)) return tr(`The control service supplies credentials for ${flag}.`,`${flag}：凭据由控制服务提供，不能由执行容器传入`);
 if (/^--(app-id|config|profile)(=|$)/.test(x)) return tr(`The control service chooses ${flag} for this workspace.`,`${flag}：飞书应用和配置由控制服务按空间选择`);
 if (/^--token(=|$)/.test(x) && !fileToken) return tr('Use --token only for file tokens with docs +media-download, docs +media-preview or drive file commands.','--token：只在 docs +media-download/+media-preview 和 drive 文件命令里作文件 token 使用');
 if (/^--output-dir(=|$)/.test(x)) return tr('The control service sets --output-dir. Use --output <filename> to download to /session/downloads.','--output-dir：保存位置由控制服务决定；下载命令用 --output <文件名>，文件存到 /session/downloads');
 if (!released && /^--yes(=|$)/.test(x)) return tr(`--yes requires approval from ${OWNER} through request_work.`,`--yes：确认高风险操作只在${OWNER}批准的工作中可用（request_work）`);
 if (!released && /^--file(=|$)/.test(x)) return tr(`Uploading with --file requires approval from ${OWNER} through request_work.`,`--file：上传本地文件只在${OWNER}批准的工作中可用（request_work）`);
 if (!download && /^--(output|download-resources)(=|$)/.test(x)) return tr(`Use ${flag} only on download commands. Other commands return results directly.`,`${flag}：只有下载命令（子命令名含 download）能保存文件，其余命令的结果直接返回`);
 if (x.startsWith('@') && !inputs.some(f => x === '@' + f.name)) {
  if (!released) return tr(`${x.slice(0,40)} requires approval from ${OWNER} to read a local file.`,`${x.slice(0, 40)}：@本地文件只在${OWNER}批准的工作中可用`);
  return tr(`Use an absolute file path after @ in ${x.slice(0,40)}.`,`${x.slice(0, 40)}：@ 后须是本地文件的绝对路径（@/…）`);
 }
 return '';
}
const MAX_ARGS = 80, MAX_ARG_CHARS = 200000;

const EHR_EMPLOYEES_PATH_RE = /^\/open-apis\/ehr\/v1\/employees(?:\?[A-Za-z0-9_=&%.,+\-\[\]]*)?$/;
const EHR_VALUE_FLAGS = new Set(['--params', '--query', '-q', '--page-size', '--page-token', '--format', '--output-format']);
const EHR_BOOL_FLAGS = new Set(['--page-all', '--raw', '--compact']);

/** Returns true only for strictly read-only GET /open-apis/ehr/v1/employees requests with safe query flags. */
export function isReadOnlyEhrEmployeesApi(args: string[]): boolean {
 if (!Array.isArray(args) || args.length < 3) return false;
 if (args[0] !== 'api' || String(args[1] || '').toUpperCase() !== 'GET') return false;
 const path = String(args[2] || '');
 if (!EHR_EMPLOYEES_PATH_RE.test(path) || path.includes('..') || /%(?:2e|2f|5c)/i.test(path)) return false;
 for (let i = 3; i < args.length; i++) {
  const a = args[i];
  if (!a || a === '--' || !a.startsWith('-')) return false;
  const eq = a.indexOf('=');
  const flag = eq >= 0 ? a.slice(0, eq) : a;
  if (EHR_BOOL_FLAGS.has(flag)) {
   if (eq >= 0) return false;
   continue;
  }
  if (EHR_VALUE_FLAGS.has(flag)) {
   if (eq >= 0) {
    if (!a.slice(eq + 1)) return false;
   } else {
    if (i + 1 >= args.length || !args[i + 1]) return false;
    i++;
   }
   continue;
  }
  return false;
 }
 return true;
}

/** Allows bot (tenant) identity exclusively for owner-originated read-only EHR employee directory reads. */
export function canUseBotIdentityForApi(args: string[], task: any): boolean {
 if (!task || !isReadOnlyEhrEmployeesApi(args)) return false;
 const origin = parseOrigin(task.origin);
 if (!origin || requestSource(task) === 'overheard') return false;
 return Boolean(origin.isOwner || isDashboardOwner(origin) || ownerAlias(origin));
}

const RESOURCE_DOWNLOAD_FLAGS = new Set(['--message-id', '--file-key', '--type', '--output']);
const FEISHU_MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const FEISHU_FILE_KEY_RE = /^[A-Za-z0-9_-]{1,256}$/;
const FEISHU_RESOURCE_TYPE_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Strictly parses `im +messages-resources-download` arguments and returns the single validated `--message-id`,
 * or `null` if repeated/missing/unknown/malformed flags or `--` appear (prevents last-flag-wins flag smuggling).
 */
export function parseResourceDownloadMessageId(args: string[]): string | null {
 if (args[0] !== 'im' || args[1] !== '+messages-resources-download') return null;
 const seen = new Set<string>();
 let messageId: string | null = null;
 let fileKey: string | null = null;
 for (let i = 2; i < args.length; i++) {
  const a = args[i];
  if (!a || a === '--' || !a.startsWith('--')) return null;
  const eq = a.indexOf('=');
  const flag = eq >= 0 ? a.slice(0, eq) : a;
  if (!RESOURCE_DOWNLOAD_FLAGS.has(flag) || seen.has(flag)) return null;
  seen.add(flag);
  let val: string;
  if (eq >= 0) {
   val = a.slice(eq + 1);
  } else {
   if (i + 1 >= args.length) return null;
   val = String(args[++i] ?? '');
  }
  if (!val || val.startsWith('-')) return null;
  if (flag === '--message-id') {
   if (!FEISHU_MESSAGE_ID_RE.test(val)) return null;
   messageId = val;
  } else if (flag === '--file-key') {
   if (!FEISHU_FILE_KEY_RE.test(val)) return null;
   fileKey = val;
  } else if (flag === '--type') {
   if (!FEISHU_RESOURCE_TYPE_RE.test(val)) return null;
  } else if (flag === '--output') {
   if (/[\x00-\x1f\x7f/\\]/.test(val) || val === '.' || val === '..') return null;
  }
 }
 return messageId && fileKey ? messageId : null;
}

const USER_SCOPE_ERROR_CODES = new Set([99991672, 99991679, 99991668, 99991677]);
const DENIED_ACCESS_CODE_RE = /\b(?:230002|230027)\b/;
const USER_SCOPE_ERROR_RE = /\b(?:missing_scope|get_as_user|99991672|99991679|99991668|99991677|user_access_token|no user(?:\s+(?:token|login|session|auth|logged\s+in))?|not logged in)\b|im:message\.[\w.:-]*get_as_user/i;

function numericErrorCode(v: unknown): number | null {
 if (typeof v === 'number' && Number.isInteger(v)) return v;
 if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
 return null;
}

/** Returns true only when larkDownload failed due to missing user OAuth scope or missing/expired user token. */
export function isUserScopeDownloadError(r: any): boolean {
 if (!r || r.ok) return false;
 const codes = [numericErrorCode(r.error?.code), numericErrorCode(r.code)].filter((c): c is number => c !== null);
 if (codes.some(c => USER_SCOPE_ERROR_CODES.has(c))) return true;
 // Explicit Feishu OpenAPI error code (e.g. 230002 not in chat, 230027 no permission, 230011 not found) must not fall back.
 if (codes.some(c => c >= 10000)) return false;
 const parts: string[] = [];
 if (typeof r.error === 'string') {
  parts.push(r.error);
 } else if (r.error && typeof r.error === 'object') {
  for (const k of ['type', 'code', 'message', 'msg', 'detail', 'hint', 'reason']) {
   const v = r.error[k];
   if (typeof v === 'string' || typeof v === 'number') parts.push(String(v));
  }
 }
 for (const k of ['msg', 'message', 'diagnostic', 'stderr']) {
  if (typeof r[k] === 'string' && r[k]) parts.push(r[k]);
 }
 // Only inspect raw non-JSON stdout when no structured error or stderr diagnostic is present.
 if (!parts.length && typeof r.output === 'string' && r.output) {
  parts.push(r.output);
 }
 const text = parts.join('\n').slice(0, 4000);
 if (!text || DENIED_ACCESS_CODE_RE.test(text)) return false;
 return USER_SCOPE_ERROR_RE.test(text);
}

function parseOrigin(raw: any): any | null {
 if (raw && typeof raw === 'object') return raw;
 if (typeof raw !== 'string') return {};
 try {
  const parsed = JSON.parse(raw || '{}');
  return parsed && typeof parsed === 'object' ? parsed : null;
 } catch {
  return null;
 }
}

function isActiveFeishuSupervisor(space: string, appId: string): boolean {
 if (!space || !appId) return false;
 const sup = getSetting('supervisor');
 return Boolean(sup && sup.spaceId === space && sup.kind === 'feishu' && sup.appId === appId);
}

/**
 * Only `im +messages-resources-download` may fall back from `--as user` to `--as bot` when the
 * owner's user OAuth token lacks `im:message.group_msg:get_as_user`:
 * - Overheard tasks (`requestSource === 'overheard'`) are always rejected.
 * - Target `lspace` must have an enabled Feishu credential matching `appId`.
 * - Owner private seat (1:1 DM, dashboard, owner CLI) is allowed, except if the message is recorded
 *   locally as `handled='denied'`, `[已撤回]`, or another person's `p2p` DM.
 * - Group chat tasks are strictly bound to Feishu, the same app, the same space (or a non-team
 *   `globalGroup` whose `configSpace === lspace` with an active matching supervisor setting),
 *   the same active group (`c.kind='group'`, `c.member=1`), and a non-denied, non-retracted message
 *   with a single validated `--message-id` and `--file-key`.
 */
export function canFallbackResourceDownloadToBot(
 args: string[],
 appId: string,
 w: {space_id: string; task: any},
 lspace: string,
): boolean {
 if (!appId || !w?.task || !lspace) return false;
 if (requestSource(w.task) === 'overheard') return false;
 const cred = credential(lspace, 'feishu');
 const credAppId = String(cred?.appId || '').trim();
 if (!cred?.enabled || !credAppId || credAppId !== appId) return false;
 const messageId = parseResourceDownloadMessageId(args);
 if (!messageId) return false;
 const origin = parseOrigin(w.task.origin);
 if (!origin) return false;

 if (ownerPrivateSeat(w.task)) {
  const localRow: any = db.prepare(
   "SELECT m.chat_id, m.handled, m.text, c.kind FROM chat_messages m " +
   "LEFT JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id " +
   "WHERE m.app_id=? AND m.message_id=? LIMIT 1",
  ).get(credAppId, messageId);
  if (localRow) {
   if (localRow.handled === 'denied' || localRow.text === '[已撤回]') return false;
   if (localRow.kind === 'p2p') {
    const isOwnerDm = cred.privateChatId
     ? localRow.chat_id === String(cred.privateChatId)
     : (origin.platform === 'feishu' && Boolean(origin.isPrivate) && Boolean(origin.isOwner)
      && (!origin.appId || String(origin.appId) === credAppId)
      && String(origin.chatId || '') === localRow.chat_id);
    if (!isOwnerDm) return false;
   }
  }
  return true;
 }

 if (origin.platform !== 'feishu') return false;
 if (origin.appId && String(origin.appId) !== credAppId) return false;
 if (origin.isPrivate || !origin.chatId) return false;

 const sameSpace = lspace === w.space_id;
 const validGlobalGroup = !IS_TEAM && w.space_id === 'private' && Boolean(origin.globalGroup) && origin.configSpace === lspace && isActiveFeishuSupervisor(lspace, credAppId);
 if (!sameSpace && !validGlobalGroup) return false;

 const msgSpace = lspace;
 const row: any = db.prepare(
  "SELECT c.kind, c.member FROM chat_messages m JOIN chats c ON c.app_id=m.app_id AND c.chat_id=m.chat_id " +
  "WHERE m.app_id=? AND m.message_id=? AND m.chat_id=? AND m.space_id=? AND c.space_id=? " +
  "AND m.handled IS NOT 'denied' AND m.text != '[已撤回]' LIMIT 1",
 ).get(credAppId, messageId, String(origin.chatId), msgSpace, msgSpace);
 return row?.kind === 'group' && !!row?.member;
}

/**
 * Re-verifies task liveness, Feishu credential stability, live supervisor/owner-DM binding, live team
 * membership, and fallback eligibility after awaiting `--as user` and before issuing `--as bot` (fail-closed).
 */
export function canFallbackResourceDownloadToBotLive(
 args: string[],
 expectedAppId: string,
 w: {task_id?: string; space_id: string; token?: string; task: any},
 lspace: string,
): boolean {
 if (!expectedAppId || !w?.task || !lspace) return false;
 const taskId = String(w.task_id || w.task?.id || '').trim();
 if (!taskId) return false;
 const check = reverifyTaskSafe(
  {
   ...(w.token ? {token: w.token} : {}),
   taskId,
   expectedSpaceId: w.space_id,
   ...(w.task?.attempts != null ? {expectedAttempts: w.task.attempts} : {}),
   requireRunning: true,
   requireCredential: {space: lspace, kind: 'feishu', appId: expectedAppId},
  },
  {checkPrivateOrigin: 'chat'},
 );
 if (!check.ok) return false;
 return canFallbackResourceDownloadToBot(args, expectedAppId, {...w, task: check.worker.task}, lspace);
}

/** Runs a Feishu CLI download as user, falling back to bot only after strict scope + live TOCTOU checks. */
export async function runDownloadWithFallback(
 lspace: string,
 final: string[],
 w: any,
 downloadFn: typeof larkDownload = larkDownload,
) {
 const initialAppId = String(credential(lspace, 'feishu')?.appId || '').trim();
 let {r, files} = await downloadFn(lspace, [...final, '--as', 'user'], sessionHome(w.task));
 let downloadHint: string | undefined;
 if (isUserScopeDownloadError(r) && canFallbackResourceDownloadToBotLive(final, initialAppId, w, lspace)) {
  const botRes = await downloadFn(lspace, [...final, '--as', 'bot'], sessionHome(w.task)).catch(() => null);
  if (botRes?.r?.ok) {
   r = botRes.r;
   files = botRes.files;
   if (botRes.files.length) {
    event('collab', tr('Downloaded Feishu group attachment via bot identity after user OAuth scope error.', '飞书用户授权缺少群附件读取权限，已安全回退为机器人身份下载附件'), lspace, w.task_id || w.task?.id);
   } else {
    downloadHint = tr(
     'Bot fallback download succeeded, but no file was handed over (the attachment may exceed the 50 MB download limit or produce no output file).',
     '已回退为机器人身份完成下载，但未交付文件（附件可能超过 50 MB 下载上限或未生成输出文件）',
    );
   }
  }
 }
 const text = JSON.stringify(r).replace(/\/tmp\/herald-lark-dl-[\w]+\/(?:[^"]*\/)?/g, '/session/downloads/');
 return {
  ...compactLark(JSON.parse(text)),
  files,
  hint: files.length
   ? tr('Saved to the listed paths. Inspect images with view_image.','已保存到上述路径；图片用 view_image 查看')
   : downloadHint,
 };
}

/** tool 'lark': run one lark-cli command for a task. */
export async function larkTool(w: any, body: any) {
 if (!Array.isArray(body.args) || body.args.length > MAX_ARGS || body.args.some((x: any) => typeof x !== 'string' || x.length > MAX_ARG_CHARS)) throw failWith(tr('Invalid CLI arguments.','CLI 参数无效'), 400);
 const args = withoutIdentity(body.args);
 if (!args.length) throw failWith(tr('Invalid CLI arguments.','CLI 参数无效'), 400);
 const first = args.slice(0, 2).join(' '), help = args.includes('--help'), schema = args[0] === 'schema';
 const origin = JSON.parse(w.task.origin), source = origin.configSpace;
 const space = w.space_id === 'private' ? (body.spaceId || source || w.space_id) : w.space_id;
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(space)) throw failWith(tr('Workspace not found.','空间不存在'), 400);
 // Borrowing a connection leaves knowledge and session memory scoped to the requesting workspace.
 const lspace = larkSpaceOf(space);
 if (origin.test) await checkTestDelivery(lspace, args);
 const owner = origin.isOwner || isDashboardOwner(origin), authorized = w.task.mode === 'work' && !!w.task.approved;
 if (['auth', 'config', 'event', 'profile', 'update', 'completion', 'doctor'].includes(args[0])) throw failWith(tr('The control service manages this command group.','该域仅供控制服务管理'), 403);
 // Borrowed Feishu runs as the owner over another company's data, and QQ is open to anyone (private chats skip the
 // audience check): only the owner's own requests and work he approved may use it.
 // Same for a WeChat chat with someone other than the owner: the private-chat path skips the audience check.
 if ((lspace !== space || origin.platform === 'weixin') && !help && !schema) must(w.task, 'lark.borrowed');
 // Downloads are local reads: any task may fetch images/files it can see, saved under /session/downloads.
 const download = !help && !schema && (/download/.test(args.slice(0, 3).join(' ')) || args.includes('--download-resources'));
 let dlArgs = [...args];
 if (download) keepOutputName(dlArgs);
 // Owner-approved work may hand local files to the CLI (--file / @path): they are copied into the CLI's working directory first.
 const released = ownerReleased(w.task) || authorizedWork(w.task);
 let inputs: {path: string, name: string}[] = [];
 if (released) inputs = localInputs(w.task, dlArgs);
 const fileToken = fileTokenCommand(args);
 for (const x of dlArgs) {
  const problem = argProblem(x, released, download, inputs, fileToken);
  if (problem) throw failWith(tr('A worker cannot supply this argument: ','此参数不允许由执行容器提供：') + problem, 403);
 }
 if (args[0] === 'im' && /^\+messages-(send|reply|edit)$/.test(args[1] || '')) {
  throw failWith(tr(`Use send_message to send as ${AGENT}. Sending as ${OWNER} is unavailable.`,`发消息请用 send_message（以 ${AGENT} 身份发出），不以${OWNER}身份代发`), 403);
 }
 if (['mail', 'calendar', 'approval'].includes(args[0]) && !help) must(w.task, 'lark.personalMail');
 // Raw API writes are open to the owner's own work, but never a message in his name (send_message speaks as the agent).
 if (args[0] === 'api' && String(args[1] || '').toUpperCase() !== 'GET' && /\/im\/v\d+\/(messages|batch_messages)/.test(String(args[2] || ''))) {
  throw failWith(tr(`Use send_message to send as ${AGENT}. Sending as ${OWNER} is unavailable.`,`发消息请用 send_message（以 ${AGENT} 身份发出），不以${OWNER}身份代发`), 403);
 }
 if (args[0] === 'api') must(w.task, 'lark.openapi', {method: args[1]});
 else if (!help && !schema) {
  const risk = await larkRisk(lspace, args);
  if (risk === 'write') must(w.task, 'lark.write', {download});
  if (risk !== 'read' && risk !== 'write') must(w.task, 'lark.highRisk', {risk});
 }
 let final = [...dlArgs];
 if (['minutes', 'vc', 'calendar'].includes(args[0]) && !help) must(w.task, 'lark.personalMeetings');
 // The user token is the owner's: requests from other people may read group conversations, never the owner's private chats.
 if (args[0] === 'im' && !help && !schema && !origin.isPrivate && !isDashboardOwner(origin)) {
  const flag = (name: string) => { const i = final.indexOf(name); return i >= 0 ? final[i + 1] : undefined; };
  const appId = credential(lspace, 'feishu')?.appId || '';
  if (!(origin.isOwner || ownerAlias(origin))) {
   if (first === 'im +messages-search') {
    const i = final.indexOf('--chat-type');
    if (i >= 0) final.splice(i, 2);
    final.push('--chat-type', 'group');
   }
   const chatId = flag('--chat-id');
   const touchesPrivate = final.includes('--user-id') || String(flag('--types') || '').includes('p2p') || (chatId && isP2P(appId, String(chatId)));
   if (touchesPrivate) must(w.task, 'lark.ownerPrivateChats');
  }
 }
 const BORROWED_DOC_DOMAINS = new Set(['docs', 'drive', 'sheets', 'wiki', 'bitable', 'base', 'slides']);
if (!help && !schema && args[0] !== 'skills') {
 const borrowed = lspace !== w.space_id && lspace === ({...LARK_BORROW, ...(getSetting('larkBorrow', {}) || {})}[w.space_id]);
 if (!(borrowed && BORROWED_DOC_DOMAINS.has(args[0]))) taint(w.task_id, [lspace]);
}
 if (download) return runDownloadWithFallback(lspace, final, w);
 // `skills` only prints the CLI's embedded documentation and takes no identity flag.
 if (args[0] === 'skills') return compactLark(await runLark(lspace, final));
 const identity = !inputs.length && canUseBotIdentityForApi(final, w.task) ? 'bot' : 'user';
 if (!inputs.length) return compactLark(await runLark(lspace, [...final, '--as', identity]));
 // Local files are read once, through a checked descriptor, into a private copy the CLI uploads from.
 const staging = join(root, 'control', 'staging');
 mkdirSync(staging, {recursive: true, mode: 0o700});
 const tmp = mkdtempSync(join(staging, 'in-'));
 try {
  const copies = inputs.map(f => {
   const path = join(tmp, f.name);
   writeFileSync(path, readFileIn(taskRoots(w.task), f.path), {mode: 0o600});
   return {path, name: f.name};
  });
  return compactLark(await runLark(lspace, [...final, '--as', 'user'], undefined, copies));
 } finally { rmSync(tmp, {recursive: true, force: true}); }
}
