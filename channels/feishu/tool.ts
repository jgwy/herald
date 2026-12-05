// The agent's Feishu tool (lark-cli as the bot, or as the owner where he authorised it): which scene's connection a
// task uses, how risky a command is, and the command itself. Who may run what is asked of core/access/policy.ts (lark.*).
//
// Entry points: larkTool (tool 'lark', one lark-cli command for a task) and larkRisk, used by channel.ts; larkSpaceOf.
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, getSetting, sessionHome, attachmentsFor, readFileIn, taskRoots, AGENT, OWNER, profile, ownerReleased, taint, must} from '../../core/sdk.ts';
import {isP2P} from './feishu.ts';
import {larkDownload} from './lark.ts';
import {runLark} from './lark.ts';
import './capabilities.ts';
const failWith = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

// ---------- the lark tool ----------

// Which space's Feishu connection a space's tasks use: its own, else the one the owner lent it (setting larkBorrow,
// default: profile.scenes[].larkFrom, e.g. a QQ scene using the main company's).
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
 const denied = () => failWith('功能测试不向飞书聊天、邮箱、参会人或任务参与者发送消息和通知', 403);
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
 if (text.length > MAX_RESULT_CHARS) return {truncated: true, note: '结果过长已截断；请缩小范围（时间、群、关键词）或分页', head: text.slice(0, MAX_RESULT_CHARS)};
 return out;
}
const safeName = (s: string) => s.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');

/** Download commands keep only the file name of --output (the CLI saves into its own folder). Edits `dlArgs` in place. */
function keepOutputName(dlArgs: string[]) {
 const i = dlArgs.findIndex((x: string) => x === '--output' || x.startsWith('--output='));
 if (i < 0) return;
 const inline = dlArgs[i].includes('=');
 const v = inline ? dlArgs[i].split('=').slice(1).join('=') : dlArgs[i + 1] || '';
 dlArgs.splice(i, inline ? 1 : 2);
 const name = safeName(String(v).split('/').pop() ?? '');
 if (name && name !== '.' && name !== '..') dlArgs.push('--output', name);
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
 if (CREDENTIAL_FLAG.test(x)) return `${flag}：凭据由控制服务提供，不能由执行容器传入`;
 if (/^--(app-id|config|profile)(=|$)/.test(x)) return `${flag}：飞书应用和配置由控制服务按空间选择`;
 if (/^--token(=|$)/.test(x) && !fileToken) return '--token：只在 docs +media-download/+media-preview 和 drive 文件命令里作文件 token 使用';
 if (/^--output-dir(=|$)/.test(x)) return '--output-dir：保存位置由控制服务决定；下载命令用 --output <文件名>，文件存到 /session/downloads';
 if (!released && /^--yes(=|$)/.test(x)) return `--yes：确认高风险操作只在${OWNER}批准的工作中可用（request_work）`;
 if (!released && /^--file(=|$)/.test(x)) return `--file：上传本地文件只在${OWNER}批准的工作中可用（request_work）`;
 if (!download && /^--(output|download-resources)(=|$)/.test(x)) return `${flag}：只有下载命令（子命令名含 download）能保存文件，其余命令的结果直接返回`;
 if (x.startsWith('@') && !inputs.some(f => x === '@' + f.name)) {
  if (!released) return `${x.slice(0, 40)}：@本地文件只在${OWNER}批准的工作中可用`;
  return `${x.slice(0, 40)}：@ 后须是本地文件的绝对路径（@/…）`;
 }
 return '';
}
const MAX_ARGS = 80, MAX_ARG_CHARS = 200000;

/** tool 'lark': run one lark-cli command for a task. */
export async function larkTool(w: any, body: any) {
 if (!Array.isArray(body.args) || body.args.length > MAX_ARGS || body.args.some((x: any) => typeof x !== 'string' || x.length > MAX_ARG_CHARS)) throw failWith('CLI 参数无效', 400);
 const args = withoutIdentity(body.args);
 if (!args.length) throw failWith('CLI 参数无效', 400);
 const first = args.slice(0, 2).join(' '), help = args.includes('--help'), schema = args[0] === 'schema';
 const origin = JSON.parse(w.task.origin), source = origin.configSpace;
 const space = w.space_id === 'private' ? (body.spaceId || source || w.space_id) : w.space_id;
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(space)) throw failWith('空间不存在', 400);
 // A space without its own Feishu (the QQ space) uses another company's Feishu tools (the main company's). Only the
 // tools are shared: the knowledge library and session memory stay in the task's own space.
 const lspace = larkSpaceOf(space);
 if (origin.test) await checkTestDelivery(lspace, args);
 const owner = origin.isOwner || origin.platform === 'dashboard', authorized = w.task.mode === 'work' && !!w.task.approved;
 if (['auth', 'config', 'event', 'profile', 'update', 'completion', 'doctor'].includes(args[0])) throw failWith('该域仅供控制服务管理', 403);
 // Borrowed Feishu runs as the owner over another company's data, and QQ is open to anyone (private chats skip the
 // audience check): only the owner's own requests and work he approved may use it.
 // Same for a WeChat chat with someone other than the owner: the private-chat path skips the audience check.
 if ((lspace !== space || origin.platform === 'weixin') && !help && !schema) must(w.task, 'lark.borrowed');
 // Downloads are local reads: any task may fetch images/files it can see, saved under /session/downloads.
 const download = !help && !schema && (/download/.test(args.slice(0, 3).join(' ')) || args.includes('--download-resources'));
 let dlArgs = [...args];
 if (download) keepOutputName(dlArgs);
 // Owner-approved work may hand local files to the CLI (--file / @path): they are copied into the CLI's working directory first.
 const released = ownerReleased(w.task);
 let inputs: {path: string, name: string}[] = [];
 if (released) inputs = localInputs(w.task, dlArgs);
 const fileToken = fileTokenCommand(args);
 for (const x of dlArgs) {
  const problem = argProblem(x, released, download, inputs, fileToken);
  if (problem) throw failWith('此参数不允许由执行容器提供：' + problem, 403);
 }
 if (args[0] === 'im' && /^\+messages-(send|reply|edit)$/.test(args[1] || '')) {
  throw failWith(`发消息请用 send_message（以 ${AGENT} 身份发出），不以${OWNER}身份代发`, 403);
 }
 if (['mail', 'calendar', 'approval'].includes(args[0]) && !help) must(w.task, 'lark.personalMail');
 // Raw API writes are open to the owner's own work, but never a message in his name (send_message speaks as the agent).
 if (args[0] === 'api' && String(args[1] || '').toUpperCase() !== 'GET' && /\/im\/v\d+\/(messages|batch_messages)/.test(String(args[2] || ''))) {
  throw failWith(`发消息请用 send_message（以 ${AGENT} 身份发出），不以${OWNER}身份代发`, 403);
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
 if (args[0] === 'im' && !help && !schema && !origin.isPrivate && origin.platform !== 'dashboard') {
  const flag = (name: string) => { const i = final.indexOf(name); return i >= 0 ? final[i + 1] : undefined; };
  const appId = credential(lspace, 'feishu')?.appId || '';
  if (!origin.isOwner) {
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
 taint(w.task_id, [lspace]);
 if (download) {
  const {r, files} = await larkDownload(lspace, [...final, '--as', 'user'], sessionHome(w.task));
  const text = JSON.stringify(r).replace(/\/tmp\/herald-lark-dl-[\w]+\/(?:[^"]*\/)?/g, '/session/downloads/');
  return {...compactLark(JSON.parse(text)), files, hint: files.length ? '已保存到上述路径；图片用 view_image 查看' : undefined};
 }
 // `skills` only prints the CLI's embedded documentation and takes no identity flag.
 if (args[0] === 'skills') return compactLark(await runLark(lspace, final));
 if (!inputs.length) return compactLark(await runLark(lspace, [...final, '--as', 'user']));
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
