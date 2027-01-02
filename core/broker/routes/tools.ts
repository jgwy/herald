import {remoteWorker,workerArgs} from '../../tasks/placement-provider.ts';
import {t as tr,localeForTask,translate} from '../../i18n/server.ts';
// Broker routes — Tools: the manifest, core and extension tools (writes recorded once), the shell in the task's container, web search, owner_config, usage.
// Entry point: toolsRoutes(broker) registers POST /owner-config, POST /usage, POST /shell, GET /tools, POST /tool, POST /web-search.
import {saveDoc} from '../../tasks/maintenance.ts';
import {randomBytes} from 'node:crypto';
import {db, getSetting, setSetting, event, now} from '../../store.ts';
import {OWNER} from '../../profile.mjs';
import {guideIndex, readGuide, knowledge as readKnowledge, taskHistory} from '../../knowledge/library.ts';
import {companyContext} from '../../knowledge/company-context.ts';
import {skillCatalog, readSkill} from '../../knowledge/skills.ts';
import {saveCheckpoint} from '../../tasks/continuity.ts';
import {harnessOf} from '../../harness.ts';
import {performTool} from '../../conversation/connectors.ts';
import {channelTool} from '../../channel.ts';
import {inbox, usageReport, decide} from '../../conversation/collab.ts';
import {ownerDesk} from '../desk.ts';
import {builtInActions,deskActions,hostAction,hostActionList,taskCommands} from '../../host-actions.ts';
import {exec} from '../../tasks/scheduler.ts';
import {extensionCall, toolManifest, searchProvider, ownerActionOf, ownerActionList} from '../../extensions.ts';
import {delegatedTask, ownerApproved, ownerSpoke, grantWrite, grantCovers} from '../../access/index.ts';
import {can, must, fromHook, taskOrigin, hookTools, guestCoreTools} from '../../access/index.ts';

import type {FastifyInstance} from 'fastify';
import {worker, recorded, tracked} from '../context.ts';

const OWNER_RULES_KEPT = 120;   // Merged and pruned by tidyRules.
/** A new rule reaches the tasks already under way in its scope with their next tool result: a task's rules are fixed
 *  when its run starts, and otherwise a running task keeps doing what a new rule just forbade. */
function tellRunning(rule: any, from: string) {
 const live = db.prepare("SELECT id,space_id,origin FROM tasks WHERE status='running' AND id<>?").all(from) as any[];
 const inScope = (t: any) => {
  const o = JSON.parse(t.origin || '{}');
  if (t.space_id === 'guest') return false;
  return rule.scope === 'all' || rule.scope === t.space_id || rule.scope === o.configSpace || rule.scope === o.chatId;
 };
 const targets = live.filter(inScope);
 const insert = db.prepare('INSERT INTO task_notices(task_id,from_task,text,created,payload) VALUES(?,?,?,?,?)');
 for (const target of targets) {
  const text = translate(localeForTask(target),'[New rule] {owner} set a persistent rule. Apply it immediately, including pending work: {text}',
   '【新规则】{owner}刚定下长期规则，从现在起照做，包括这一轮还没做的部分：{text}',{owner:OWNER,text:rule.text});
  insert.run(target.id,from,text,now(),JSON.stringify({kind:'rule'}));
 }
 return targets.length;
}
const PENDING_APPROVALS_SQL = "SELECT substr(id,1,8) id,space_id,title,created FROM tasks WHERE status='awaiting_approval' ORDER BY created DESC LIMIT 20";

const SHELL_MAX_COMMAND_CHARS = 100000;
const SHELL_MAX_SECONDS = 1800;   // Longer work runs as a background job.
const SHELL_MAX_BUFFER = 4 * 1024 * 1024;

// The command reaches bash on stdin, never in argv: with `bash -c <command>`, a `pkill -f <pattern>` (or a
// `ps | grep <pattern>` + kill) inside the command matched the shell running it and killed it (exit 143).
// The wrapper reads the whole script first, then gives the command an empty stdin as before (a command
// that reads stdin must not eat the rest of the script, as it would with `bash -s`).
const SHELL_WRAPPER = 'IFS= read -r -d "" HERALD_COMMAND; exec </dev/null; umask 002; eval "$HERALD_COMMAND"';

// A shell result goes back whole into the model's context (Claude Code refuses an MCP result over ~25k tokens, which a
// large `cat` easily exceeds). Long output keeps its head and tail, where commands put what matters.
const SHELL_OUTPUT_HEAD = 16000;
const SHELL_OUTPUT_TAIL = 8000;

/** `s` cut to its head and tail with a note in between, when longer than both together. */
export function headAndTail(s: string, head = SHELL_OUTPUT_HEAD, tail = SHELL_OUTPUT_TAIL) {
 if (s.length <= head + tail) return s;
 const dropped = s.length - head - tail;
 const note = tr("\n…[Omitted {dropped} of {length} characters. Save the full output to a file and inspect it with grep, sed, head or tail.]…\n", "\n…[中间 {dropped} 字符已省略（共 {length}）；要看全部就把输出写到文件，再用 grep/sed -n/head/tail 分段读]…\n", {dropped, length: s.length});
 return s.slice(0, head) + note + s.slice(s.length - tail);
}

/** What a non-zero exit means, for the exits the model can't explain itself (killed, timed out). */
export function exitNote(exitCode: number, timeoutSeconds: number, timedOut: boolean) {
 if (timedOut) return tr("Stopped after {timeoutSeconds} seconds (maximum timeoutSeconds {SHELL_MAX_SECONDS}). Use schedule_wake or nohup with & for background work.", "超时：超过 {timeoutSeconds} 秒被终止（timeoutSeconds 最大 {SHELL_MAX_SECONDS}）；等作业用 schedule_wake 或 nohup … & 后台运行", {timeoutSeconds, SHELL_MAX_SECONDS});
 if (exitCode === 124) return tr("Exit 124: the command's own timeout expired.", "exit 124：命令里的 timeout 到时终止了它（不是本工具的时限）");
 if (exitCode === 143) return tr("Exit 143 (SIGTERM). A broad pkill or kill may have matched the shell or its parent. Check with a narrower process search.", "被 SIGTERM 终止（exit 143）：命令里的 pkill -f / kill 多半匹配到了运行它的 shell 或父进程；用更精确的模式（如 pgrep -f \"^python3 train.py\"）先看清再杀");
 if (exitCode === 137) return tr("Exit 137 (SIGKILL). Check memory limits or an external kill signal.", "被 SIGKILL 终止（exit 137）：多半是内存不足，或被 kill -9");
 return '';
}

// docker exec inherits the exact PATH supplied on docker run, including trusted shims and user tools.
// Runs a command in the task's container; a failure (non-zero exit, timeout) becomes the result, it never throws.
export async function runInContainer(task: any, command: string, timeoutSeconds: number, req?:any) {
 const remote=remoteWorker(task.container);
 const offline=()=>({exitCode:1,stdout:'',stderr:tr('Remote worker unavailable.','远端执行节点暂不可用。')});
 const args=await workerArgs(task.container,[
  'exec', '-i', '-e', 'HOME=/session/home', '-e', 'NODE_PATH=/opt/authoring/node_modules', task.container,
  'timeout', '--signal=TERM', String(timeoutSeconds), 'bash', '-c', SHELL_WRAPPER,
 ]).catch(()=>null);
 if(!args)return offline();
 if(remote){
  if(!req)return offline();
  const current=worker(req,{fresh:true}).task;
  if(current.container!==task.container||current.attempts!==task.attempts)return offline();
 }
 const run=exec('docker',args,{timeout: (timeoutSeconds + 10) * 1000, maxBuffer: SHELL_MAX_BUFFER});
 const started = Date.now();
 run.child.stdin?.on('error', () => {});
 run.child.stdin?.end(command);
 try {
  const r = await run;
  return {exitCode: 0, stdout: r.stdout, stderr: r.stderr};
 } catch (e: any) {
  if(remote&&(!Number.isInteger(e.code)||[125,255].includes(e.code)||/docker daemon|ssh:|error during connect|dial-stdio/i.test(e.stderr||'')))return offline();
  const stdout = String(e.stdout || '');
  const stderr = String(e.stderr || '');
  // Not an exit code: the process was killed by our own timeout, or by the output buffer limit, or never started.
  if (typeof e.code !== 'number') {
   let why = tr("Command interrupted: ", "命令执行中断：") + String(e.code || e.signal || e.message || '').slice(0, 200);
   if (e.killed) why = exitNote(124, timeoutSeconds, true);
   if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') why = tr("Command stopped after exceeding {first} MB of output. Save output to a file and inspect it in sections.", "输出超过 {first} MB，命令被终止；把输出写到文件，再用 head/tail/grep 看", {first: SHELL_MAX_BUFFER / 1024 / 1024});
   return {exitCode: 1, stdout, stderr: stderr ? stderr + '\n' + why : why};
  }
  // Our `timeout` also exits 124, but only once the whole limit has passed; earlier, a timeout inside the command fired.
  const timedOut = e.code === 124 && Date.now() - started >= timeoutSeconds * 1000 - 1000;
  const note = exitNote(e.code, timeoutSeconds, timedOut);
  if (!note) return {exitCode: e.code, stdout, stderr};
  return {exitCode: e.code, stdout, stderr: stderr ? stderr + '\n' + note : note};
 }
}

/** A write's one-line description for the grant record: tool, action and path or command. */
function writeSummary(b: any) {
 const target = b.path || b.remote || b.args || b.action || '';
 return `${b.tool} ${b.action || ''} ${typeof target === 'string' ? target : JSON.stringify(target)}`.slice(0, 200);
}

export function toolsRoutes(broker: FastifyInstance) {
 broker.post('/owner-config', async (req: any, reply) => {
  const w = worker(req), o = JSON.parse(w.task.origin || '{}');
  // Who may change what: core/access/policy.ts (config.change).
  const self = ownerSpoke(w.task);
  {
   const why = can(w.task, 'config.change', {body: req.body || {}});
   if (why) return reply.code(403).send({error: why});
  }
  if (!self) (w.task as any).configBy = o.senderName || o.senderId || tr("Member", "成员");
  const b = req.body || {};
  const space = w.space_id === 'private' ? (o.configSpace || 'private') : w.space_id;
  const chatScope = () => {
   if (!o.chatId) throw Object.assign(new Error(tr("Use scope=company or all outside a group.", "当前不在群聊里，scope 用 company 或 all")), {statusCode: 400});
   return o.chatId;
  };
  const scopeOf = (x: string) => x === 'all' ? 'all' : x === 'chat' ? chatScope() : space;

  if (b.action === 'rule_add') {
   const text = String(b.text || '').trim().slice(0, 600);
   if (!text) return reply.code(400).send({error: tr("Rule text required.", "规则内容为空")});
   const rules = getSetting('ownerRules', []) || [];
   // replaces: the ids this rule merges. It takes their scope (the daily tidy runs in the private space, where
   // scopeOf would turn a company's or a chat's rule into a private one) and they go in the same step.
   const replaces = (Array.isArray(b.replaces) ? b.replaces : []).map(String);
   const merged = rules.filter((r: any) => replaces.includes(r.id));
   if (replaces.length && merged.length !== replaces.length) return reply.code(400).send({error: tr("Some replacement IDs do not exist.", "replaces 里有不存在的规则编号")});
   const scopes = [...new Set(merged.map((r: any) => r.scope))];
   if (scopes.length > 1) return reply.code(400).send({error: tr("Merge rules only within the same scope.", "只能合并范围相同的规则")});
   const left = rules.filter((r: any) => !replaces.includes(r.id));
   // Full: say so instead of dropping the oldest rule unseen.
   if (left.length >= OWNER_RULES_KEPT) return reply.code(409).send({error: tr("Limit of {OWNER_RULES_KEPT} persistent rules reached. Merge with replaces or remove old rules.", "长期规则已满 {OWNER_RULES_KEPT} 条：先合并（replaces）或删除旧的", {OWNER_RULES_KEPT})});
   const r = {id: randomBytes(3).toString('hex'), scope: scopes[0] || scopeOf(String(b.scope || 'company')), text, created: now(), task: w.task_id};
   left.push(r);
   setSetting('ownerRules', left);
   event('auth', tr("Owner {first} a persistent rule ({scope}): {third}", "本人{first}长期规则（{scope}）：{third}", {first: replaces.length ? tr('merged {n} rules into','合并 {n} 条为',{n:replaces.length}) : tr('added','新增'), scope: r.scope, third: text.slice(0,120)}), space, w.task_id);
   const told = tellRunning(r, w.task_id);
   return {ok: true, rule: r, replaced: replaces.length, toldRunning: told};
  }
  if (b.action === 'rule_remove') {
   const rules = getSetting('ownerRules', []) || [], left = rules.filter((r: any) => r.id !== b.id);
   setSetting('ownerRules', left);
   return {ok: true, removed: rules.length - left.length};
  }
  if (b.action === 'list') {
   return {
    rules: getSetting('ownerRules', []) || [],
    pending: db.prepare(PENDING_APPROVALS_SQL).all(),
   };
  }
  if (b.action === 'approve') {
   const idPrefix = String(b.taskId || '').slice(0, 36) + '%';
   const t: any = db.prepare("SELECT * FROM tasks WHERE id LIKE ? AND status='awaiting_approval'").get(idPrefix);
   if (!t) return reply.code(404).send({error: tr("No such pending task.", "没有这个待批准任务")});
   decide(t, b.approve !== false);
   return {ok: true, task: t.id.slice(0, 8), approved: b.approve !== false};
  }
  // can(config.change) has already checked the requested operation above.
  if (deskActions.includes(b.action) || hostAction(b.action)) {
   try {
    return await ownerDesk(w, b);
   } catch (e: any) {
    return reply.code(e.statusCode || 400).send({error: e.message});
   }
  }
  const ext = ownerActionOf(String(b.action || ''));
  if (ext) {
   try {
    return await ext.run(w, b);
   } catch (e: any) {
    return reply.code(e.statusCode || 400).send({error: e.message});
   }
  }
  const actions = [...builtInActions, ...(self || ownerApproved(w.task) ? hostActionList(!self).map(a => a.name) : []), ...ownerActionList().map(a => a.name)];
  return reply.code(400).send({error: tr("Allowed actions: ", "action 只能是 ") + actions.join(' / ')});
 });

 broker.post('/usage', async (req: any, reply) => {
  const w = worker(req);
  {
   const why = can(w.task, 'usage.read');
   if (why) return reply.code(403).send({error: why});
  }
  const d = Math.min(90, Math.max(1, Number(req.body?.days) || 1));
  return usageReport(d);
 });

 broker.post('/shell', async (req: any, reply) => {
  const w = worker(req);
  if (!harnessOf(w.task.executor)) return reply.code(403).send({error: tr("This harness cannot call the endpoint.", "该执行器不可调用此接口")});
  const {command, timeoutSeconds = 120} = req.body || {};
  // A NUL byte would end the script early (the wrapper reads it up to NUL), so such a command is refused.
  const badCommand = typeof command !== 'string' || !command || command.length > SHELL_MAX_COMMAND_CHARS || command.includes('\0');
  if (badCommand || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > SHELL_MAX_SECONDS) {
   return reply.code(400).send({error: tr("Invalid command arguments.", "命令参数无效")});
  }
  const executor = String(w.task?.executor || 'claude-code');
  saveCheckpoint(w.task_id, executor, 'tool/call', command);
  let result = await runInContainer(w.task, command, timeoutSeconds,req);
  // The task's own token never goes back to the model (redacted before cutting, so no half token survives a cut).
  const token = String(req.headers.authorization?.replace(/^Bearer /, ''));
  result = JSON.parse(JSON.stringify(result).split(token).join('[redacted]'));
  result = {...result, stdout: headAndTail(result.stdout), stderr: headAndTail(result.stderr)};
  saveCheckpoint(w.task_id, executor, 'tool/result', JSON.stringify(result));
  return result;
 });

 // Extension tools (extensions.ts): the task's audience may use it; a write needs the tool.write capability
 // (core/access/policy.ts), and is recorded like the core's writes.
 broker.get('/tools', async (req: any) => {
  const t = worker(req).task;
  const m = toolManifest(t);
  if (fromHook(taskOrigin(t))) return {...m,coreTools:hookTools(taskOrigin(t))};
  return {...m, tools: [...m.tools, ...(taskCommands?.list(t) ?? [])], coreTools: guestCoreTools(t)};
 });
 broker.post('/tool', async (req: any) => {
  const w = worker(req), b = req.body;
  const own = taskCommands?.resolve(w.task, b);
  if (own) {
   saveCheckpoint(w.task_id, String(w.task?.executor || 'claude-code'), 'tool/call', own.command);
   const token = String(req.headers.authorization?.replace(/^Bearer /, ''));
   const r = JSON.parse(JSON.stringify(await runInContainer(w.task, own.command, own.timeoutSeconds,req)).split(token).join('[redacted]'));
   return {...r, stdout: headAndTail(r.stdout), stderr: headAndTail(r.stderr)};
  }
  const x = extensionCall(w.task, b);
  if (x) {
   if (x.mutating) must(w.task, 'tool.write', {tool: x.name});
   if (!x.mutating) return x.tool.run(w, x.args);
   const operationArgs = x.tool.operationArgs?.(x.args, w.task);
   return recorded(w, b, id => {
    if (delegatedTask(w.task) && grantCovers(w.task, x.name)) grantWrite(w.task, x.name, writeSummary(b), 0, id);
    return x.tool.run(w, x.args);
   }, operationArgs);
  }
  const ct = channelTool(String(b.tool || ''));
  const mutating = (b.tool === 'git' && b.action === 'push')
   || (b.tool === 'gitlab' && ['post', 'put', 'archive'].includes(b.action))
   || (b.tool === 'github' && ['post', 'patch', 'put'].includes(b.action))
   || (!!ct?.risk && await ct.risk(w, b) !== 'read');
  if (mutating && !ct?.daily && delegatedTask(w.task)) must(w.task, 'tool.write', {tool: b.tool});
  if (b.tool === 'guide') return b.id ? readGuide(String(b.id), w.task) : guideIndex(w.task);
  if (b.tool === 'knowledge-search' || b.tool === 'knowledge-read') return tracked(w, readKnowledge, b);
  if (b.tool === 'history') return tracked(w, taskHistory, b);
  if (b.tool === 'company') return tracked(w, companyContext, b);
  if (b.tool === 'inbox') return tracked(w, inbox, b);
  if (b.tool === 'skills') return b.name ? readSkill(b.name, w.task) : skillCatalog(w.task);
  if (!mutating) return performTool(w, b, saveDoc);
  return recorded(w, b, id => {
   if (!ct?.daily && delegatedTask(w.task) && grantCovers(w.task, String(b.tool))) grantWrite(w.task, String(b.tool), writeSummary(b), 0, id);
   return performTool(w, b, saveDoc);
  });
 });

 // Executors without a hosted web search: the first extension with a webSearch provider serves it.
 broker.post('/web-search', async (req: any, reply) => {
  const w = worker(req), search = searchProvider();
  if (!search) return reply.code(404).send({error: tr("Web search is unavailable. Use curl to read known URLs.", "没有配置联网搜索；可以用 curl 直接读已知网址")});
  const query = String(req.body?.query || '').trim().slice(0, 400);
  const num = Math.max(1, Math.min(10, Math.floor(Number(req.body?.num)) || 8));
  if (!query) return reply.code(400).send({error: tr("A query is required.", "query 为空")});
  return search(w, {query, num});
 });
}
