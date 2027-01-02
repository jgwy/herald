// Codex CLI as a Herald harness. Runs inside the task container (which is the sandbox); every model request
// goes to the control service's /v1/responses relay (it adds the real key, records usage and enforces the step
// budget), so no provider credential ever enters the container. Herald's own tools are reached through herald-tool.
// Mounted at /opt/worker/harnesses/codex/; the rules and profile are the core's.
// Reads the task as JSON on stdin; writes /session files and CODEX_HOME's config.toml (relay provider, Herald's MCP server,
// the deployment's MCP servers), runs `codex exec` (or `exec resume --last`), checkpoints its JSON events, and posts
// the last message as /result (or /failure).
import {systemFor,sessionSystem} from '/opt/worker/prompts/index.mjs';
import {AGENT,OWNER,TZ} from '/opt/worker/core/profile.mjs';
import {notes} from './notes.mjs';
import {spawn} from 'node:child_process';
import {readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync} from 'node:fs';

let raw = '';
// The task comes as a file (detached container, core/tasks/scheduler.ts) or, from older control services, on stdin.
if (process.env.HERALD_INPUT) {
 raw = readFileSync(process.env.HERALD_INPUT, 'utf8');
 rmSync(process.env.HERALD_INPUT, {force: true});
} else for await (const chunk of process.stdin) raw += chunk;
const task = JSON.parse(raw);
// A refused connection means the control service is restarting (a deploy): the request never arrived, so it is safe
// to send again. Retried with backoff for up to two minutes; any other failure is reported at once.
const BROKER_RETRY_MS = 120000;
async function brokerFetch(url, opts) {
 const until = Date.now() + BROKER_RETRY_MS;
 for (let wait = 1000; ; wait = Math.min(wait * 2, 10000)) {
  try { return await fetch(url, opts); } catch (e) {
   if ((e?.cause?.code || e?.code) !== 'ECONNREFUSED' || Date.now() + wait > until) throw e;
   await delayMs(wait);
  }
 }
}
const delayMs = ms => new Promise(r => setTimeout(r, ms));
/** A control-service call: POST with a JSON body, or GET without one. */
const call = async (path, body) => {
 const r = await brokerFetch(task.broker + path, {
  method: body ? 'POST' : 'GET',
  headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
  body: body ? JSON.stringify(body) : undefined,
 });
 const d = await r.json();
 if (!r.ok) throw new Error(d.error || (task.locale === 'en' ? `Control service request failed` : '控制服务请求失败'));
 return d;
};
const checkpoint = (kind, text) => call('/checkpoint', {executor: 'codex', kind, text}).catch(() => {});

const home = '/session/codex';
mkdirSync(home, {recursive: true});
mkdirSync('/session/home', {recursive: true});
writeFileSync('/tmp/herald-task.json', JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});
const index = {
 identity: AGENT, owner: OWNER, timezone: TZ, now: new Date().toISOString(), workspace: task.space, mode: task.mode, executor: 'codex',
 audience: task.audience, chat: task.chat || null, notes: '/session/notes.md', continuity: '/session/continuity.json',
 guides: task.guides, knowledge: task.knowledge,
};
writeFileSync('/session/index.json', JSON.stringify(index, null, 2));
writeFileSync('/session/continuity.json', JSON.stringify(task.continuity || {}, null, 2));
if (!existsSync('/session/notes.md')) writeFileSync('/session/notes.md', (task.locale === 'en' ? `# Session notes\n\n` : '# 会话笔记\n\n'));

/** A saved Codex session exists: this round resumes it. */
const resume = existsSync(`${home}/sessions`) && readdirSync(`${home}/sessions`, {recursive: true}).some(f => String(f).endsWith('.jsonl'));
// Same rule handling as Claude: the session keeps its starting instructions; later rule changes follow the message.
const rules = `${systemFor(task)}\n\n${notes(task,{AGENT})}\n`;
const {system: instructions, update} = sessionSystem(rules, `${home}/system.json`, !resume);
writeFileSync(`${home}/instructions.md`, instructions);
try { (await import('node:fs')).rmSync(`${home}/AGENTS.md`, {force: true}); } catch {}
// A persistent CODEX_HOME retains the conversation, but its generated configuration
// includes this task's bearer and external MCP values. Keep those bytes on tmpfs.
const configPath = '/tmp/codex-config.toml';
const configLink = `${home}/config.toml`;
rmSync(configLink, {force: true});
const config = `${task.model ? `model = ${JSON.stringify(task.model)}\n` : ''}model_provider = "herald"
approval_policy = "never"
sandbox_mode = "danger-full-access"
model_instructions_file = "/session/codex/instructions.md"
model_verbosity = "low"
model_reasoning_summary = "none"
model_reasoning_effort = ${JSON.stringify(task.effort === 'high' ? 'high' : task.effort === 'low' ? 'low' : 'medium')}
[model_providers.herald]
name = "Herald relay"
base_url = ${JSON.stringify(task.broker + '/v1')}
env_key = "HERALD_TOKEN"
wire_api = "responses"
request_max_retries = 2
stream_max_retries = 2
check_for_update_on_startup = false
[analytics]
enabled = false
[shell_environment_policy]
inherit = "all"
[mcp_servers.herald]
command = "node"
args = ["/opt/herald-mcp/core/mcp/server.mjs"]
startup_timeout_sec = 30
tool_timeout_sec = 3600
[mcp_servers.herald.env]
HERALD_MCP_CONFIG = ${JSON.stringify(JSON.stringify({broker: task.broker, token: task.token}))}
HERALD_PROFILE = ${JSON.stringify(process.env.HERALD_PROFILE || '')}
`;
// The deployment's own MCP servers (config/mcp.json, filtered for this task by the control service).
const q = JSON.stringify;
/** A TOML table of string pairs (headers, env), or nothing when empty. */
const pairsTable = (name, pairs) => Object.keys(pairs || {}).length
 ? `[${name}]\n${Object.entries(pairs).map(([k, v]) => `${q(k)} = ${q(v)}`).join('\n')}\n`
 : '';
/** One deployment MCP server as config.toml tables: a url (with its headers) or a command (with its env). */
const mcpToml = m => m.url
 ? `[mcp_servers.${m.name}]\nurl = ${q(m.url)}\n${pairsTable(`mcp_servers.${m.name}.http_headers`, m.headers)}`
 : `[mcp_servers.${m.name}]\ncommand = ${q(m.command)}\nargs = ${q(m.args || [])}\nstartup_timeout_sec = 60\ntool_timeout_sec = 600\n`
  + pairsTable(`mcp_servers.${m.name}.env`, m.env);
const servers = (task.mcpServers || []).filter(m => m.transport !== 'sse');
writeFileSync(configPath, config + servers.map(mcpToml).join(''), {mode: 0o600, flag: 'wx'});
symlinkSync(configPath, configLink);

const common = ['--json', '--skip-git-repo-check', '-C', '/workspace', '-o', '/tmp/codex-last.txt', '--dangerously-bypass-approvals-and-sandbox'];
// Images already downloaded from the message go in as real image inputs.
const images = (task.images || []).filter(p => existsSync(p)).flatMap(p => ['-i', p]);
// `codex exec resume` takes no -C (the process already runs in /workspace); passing it made every follow-up fail.
const withoutCwd = common.filter((x, i, a) => x !== '-C' && a[i - 1] !== '-C');
const args = resume ? ['exec', 'resume', '--last', ...withoutCwd, ...images, '-'] : ['exec', ...common, ...images, '-'];
const env = {
 ...process.env, CODEX_HOME: home, HOME: '/session/home', HERALD_TOKEN: task.token, TZ,
 PATH: `/opt/tools/codex/bin:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`, NO_COLOR: '1',
};
/** Checkpoint text limits: tool calls and outputs, agent messages. */
const CALL_CHECKPOINT_CHARS = 4000, MESSAGE_CHECKPOINT_CHARS = 24000;
/** Checkpoints a finished tool call, shell command, web search or agent message, and failures. */
function onEvent(e) {
 const item = e.item || {};
 const done = e.type === 'item.completed';
 if (done && item.type === 'mcp_tool_call') {
  const info = {name: `${item.server}.${item.tool}`, arguments: item.arguments, status: item.status};
  void checkpoint('tool/call', JSON.stringify(info).slice(0, CALL_CHECKPOINT_CHARS));
 }
 else if (done && item.type === 'web_search') void checkpoint('tool/call', JSON.stringify({name: 'web_search', query: item.query}));
 else if (done && item.type === 'command_execution') {
  const output = String(item.aggregated_output || '').slice(0, CALL_CHECKPOINT_CHARS);
  void checkpoint('tool/call', JSON.stringify({name: 'shell', command: item.command, exitCode: item.exit_code, output}));
 }
 else if (done && item.type === 'agent_message') void checkpoint('assistant/message', String(item.text || '').slice(0, MESSAGE_CHECKPOINT_CHARS));
 else if (e.type === 'turn.failed' || e.type === 'error') void checkpoint('error', JSON.stringify(e).slice(0, CALL_CHECKPOINT_CHARS));
}

// Redirect codex's unpacked temp folder onto container tmpfs so it never accumulates in /session/codex or backups.
rmSync(`${home}/.tmp`, {recursive: true, force: true});
mkdirSync('/tmp/codex-tmp', {recursive: true});
symlinkSync('/tmp/codex-tmp', `${home}/.tmp`);

let stderr = '', events = 0;
const child = spawn('/opt/tools/codex/bin/codex', args, {cwd: '/workspace', env, stdio: ['pipe', 'pipe', 'pipe']});
let stopping = false;
process.on('SIGTERM', () => { stopping = true; child.kill('SIGTERM'); });
child.stdin.end(update ? `${task.prompt}\n\n${update}` : task.prompt);
let buf = '';
child.stdout.on('data', d => {
 buf += d;
 let i;
 while ((i = buf.indexOf('\n')) >= 0) {
  const line = buf.slice(0, i);
  buf = buf.slice(i + 1);
  let e;
  try { e = JSON.parse(line); } catch { continue; }
  events++;
  onEvent(e);
 }
});
child.stderr.on('data', d => { stderr = (stderr + d).slice(-6000); });
try {
 const code = await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', resolve);
 });
 const text = existsSync('/tmp/codex-last.txt') ? readFileSync('/tmp/codex-last.txt', 'utf8').trim() : '';
 if (stopping) { process.exitCode = 1; } // stopped (cancel, the liveness patrol): the task's status is already set, not failed
 else if (code !== 0 || !text) {
  const tail = (stderr || (task.locale === 'en' ? `No output` : '没有输出')).split(task.token).join('[redacted]').slice(-1200);
  await call('/failure', {error: (task.locale === 'en' ? `Codex did not finish (exit ${code}, ${events} events): ${tail}` : `Codex 未完成本轮（退出码 ${code}，事件 ${events}）：${tail}`)});
  process.exitCode = 1;
 } else {
  const schedule = existsSync('/tmp/herald-schedule.json') ? JSON.parse(readFileSync('/tmp/herald-schedule.json', 'utf8')) : null;
  await call('/result', {executor: 'codex', text, schedule});
 }
} catch (e) {
 await call('/failure', {error: String(e.message).slice(0, 1500)}).catch(() => {});
 process.exitCode = 1;
} finally {
 rmSync(configLink, {force:true});
 rmSync(configPath, {force:true});
 rmSync(`${home}/.tmp`, {recursive: true, force: true});
}
