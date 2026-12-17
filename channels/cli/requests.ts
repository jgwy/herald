// The signed-in account and short requests (herald whoami / ask / status / cancel): the prompt a CLI request is sent
// with, inline files, and the request's progress and answer. Part of the CLI server (server.ts).
import {randomBytes} from 'node:crypto';
import {mkdirSync, writeFileSync, statSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, now, event, sessionContainsTest} from '../../core/store.ts';
import {taskCreate, stopTask} from '../../core/tasks/scheduler.ts';
import {harnessOf, mainHarness} from '../../core/harness.ts';
import {AGENT, OWNER, localTime} from '../../core/profile.mjs';
import {cliBusyText, cliPrompt, cliRedact, cliUserInfo} from '../../core/extensions.ts';
import {tierOf} from '../../core/access/index.ts';
import {GB, GUEST_FILE_CAP, MB, VISITOR_FILE_CAP, capOf, checkRequestLimits, chownToWorker, cliUser, duBytes, ensureWorkspace, fail, inWorkspace, maxActiveOf, requestsActive, requestsToday} from './accounts.ts';
/** Who is asking and what they may expect, by tier. */
function requestHead(u: any, visitor: boolean) {
 if (u.role === 'owner') return `【命令行短请求】${OWNER}在自己电脑上用 herald 命令发来的请求。本轮内给出答复，不要安排后续唤醒或长期跟踪；耗时的工作提交后告诉他编号，他会自己查。`;
 if (visitor) return `【命令行短请求】来自${OWNER}的访客「${u.name}」（访客账号）。访客只能问问题：可以查资料、搜网页、读对方附带的文件并回答；朋友账号的其它功能（执行类操作、资源和文件下载）都没有，对方要这些就说明访客账号没有这个功能、可以请${OWNER}升级成朋友账号，不要尝试绕过。答案直接写在回复里（对方拿不到你生成的文件）。`;
 return `【命令行短请求】来自${OWNER}的朋友「${u.name}」。${cliPrompt(u)}`;
}
// Friends kept writing "actually do it, not just a plan": doing it is the default for a CLI request.
const DO_IT = '\n对方用命令行发请求，默认就是要你去做：能做的直接做完再答复（提交了作业就给出作业号和怎么查），不要只给计划或命令让对方自己执行；做不了的说清卡在哪一步、缺什么。';
const TEST_NOTE = `\n【功能测试】这是开发者对 ${AGENT} 的测试请求。进展和待确认事项留在终端，测试内容不写进知识库。飞书可做读取及普通文档、表格编辑，请勿向真实用户投递消息或通知。`;

/** One line per other request in progress, with what it holds (extensions' cliBusy, e.g. its jobs). */
function busyLine(t: any) {
 const title = String(t.title).replace(/^命令行：/, '').slice(0, 60);
 const holds = cliBusyText(t.id);
 return `- ${t.id.slice(0, 8)}（${t.status}）${title}${holds ? '；' + holds : ''}`;
}
// The friend's other requests still in progress and the jobs they hold: parallel requests on one plan didn't know
// of each other and blamed "other people's" jobs that were their own.
function busyText(u: any) {
 const busy = db.prepare("SELECT id,title,status FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND status IN ('queued','running','scheduled','awaiting_approval') ORDER BY created")
  .all(u.id) as any[];
 if (!busy.length) return '';
 return `\n对方还有 ${busy.length} 个请求在进行（可能和这条有关：不重复它们在做的事，要接手先看它们的作业和 /workspace/out 里的产物）：\n${busy.map(busyLine).join('\n')}`;
}

const MAX_PROMPT_CHARS = 30000;
const MAX_INLINE_FILES = 20;
const MAX_UPLOADED_FILES = 50;

/** Files sent inline with the request (base64) land in the requester's workspace under inbox/<tag>/; returns their /workspace paths. */
function saveInlineFiles(u: any, space: string, tag: string, list: any[]) {
 if (list.length > MAX_INLINE_FILES) throw fail('At most 20 files per request', 400);
 const base = u.role === 'owner' ? join(root, 'spaces', space, 'workspace') : ensureWorkspace(u);
 const inbox = join(base, 'inbox');
 const dir = join(inbox, tag);
 mkdirSync(inbox, {recursive: true, mode: 0o770});
 mkdirSync(dir, {mode: 0o770});
 const files: string[] = [];
 try {
  for (const f of list) {
   const name = String(f?.name || '').split(/[\\/]/).pop()!.replace(/[^\w.\-一-龥]/g, '_').slice(0, 120);
   if (!name || name === '.' || name === '..' || typeof f.data !== 'string') throw fail('Invalid file', 400);
   writeFileSync(join(dir, name), Buffer.from(f.data, 'base64'), {mode: 0o660});
   files.push(`/workspace/inbox/${tag}/${name}`);
  }
  const written = files.map(x => join(base, x.slice('/workspace/'.length)));
  for (const p of [inbox, dir, ...written]) chownToWorker(p);
  return {dir, files};
 } catch (err) {
  rmSync(dir, {recursive: true, force: true});
  throw err;
 }
}

/** The signed-in account (herald whoami). */
export function accountRoutes(app: any) {
 app.get('/api/cli/me', async (req: any) => {
  const u = cliUser(req);
  const used = requestsToday(u);
  const active = requestsActive(u);
  const visitor = tierOf(u) === 'visitor';
  const workspace = u.role === 'owner' ? null : {
   used: await duBytes(ensureWorkspace(u)),
   cap: capOf(u),
   fileCap: visitor ? VISITOR_FILE_CAP : GUEST_FILE_CAP,
  };
  return {
   id: u.id, name: u.name, role: u.role, ...cliUserInfo(u), daily: u.daily, usedToday: used,
   active, maxActive: u.role === 'owner' ? null : maxActiveOf(u), feishu: !!u.open_id, keyPrefix: u.keyPrefix || null, since: u.created,
   tier: tierOf(u), workspace,
  };
 });
}

/** Short requests (herald ask / status / cancel). */
export function requestRoutes(app: any) {
 app.post('/api/cli/ask', {bodyLimit: 80 * MB}, async (req: any) => {
  let u = cliUser(req);
  const b = req.body || {};
  const prompt = String(b.prompt || '').trim();
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) throw fail('The request is empty or longer than 30,000 characters', 400);
  checkRequestLimits(u);

  const space = u.role === 'owner' ? String(b.space || 'private') : 'guest';
  if (!db.prepare("SELECT id FROM spaces WHERE id=? AND kind NOT IN ('shared')").get(space)) throw fail('Unknown scene', 400);
  // Uploaded files land in the requester's workspace under inbox/<tag>/.
  const tag = localTime().replace(/[-: ]/g, '').slice(2) + '-' + randomBytes(8).toString('hex');
  const inline = Array.isArray(b.files) && b.files.length ? saveInlineFiles(u, space, tag, b.files) : null;
  const files = inline?.files || [];
  // Files sent beforehand with the resumable upload (herald ask -f uses it for anything large).
  try {
   if (Array.isArray(b.uploaded)) {
    for (const x of b.uploaded.slice(0, MAX_UPLOADED_FILES)) {
     const {abs, rel} = inWorkspace(u, String(x), true);
     if (statSync(abs).isFile()) files.push('/workspace/' + rel);
    }
   }
   if (u.role !== 'owner') {
    const used = await duBytes(ensureWorkspace(u), 20000);
    // Other asks or an account change may have won while du ran. taskCreate inserts
    // synchronously before its first await, so keep the rest of admission synchronous.
    u = cliUser(req);
    checkRequestLimits(u);
    if (used > capOf(u)) {
     throw fail(`Your workspace uses ${(used / GB).toFixed(1)} GB, over the ${capOf(u) / GB} GB limit; new requests are paused until the owner cleans it up`, 507);
    }
   }
  } catch (err) {
   if (inline) rmSync(inline.dir, {recursive: true, force: true});
   throw err;
  }

  // --continue reuses the conversation of an earlier request by the same person.
  let sessionKey: string | null = null, test = u.role === 'owner' && b.test === true;
  if (b.continue) {
   const prev: any = db.prepare("SELECT session_key,json_extract(origin,'$.test') test FROM tasks WHERE id LIKE ? AND json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1")
    .get(String(b.continue).slice(0, 36) + '%', u.id);
   if (!prev) throw fail('Request to continue not found', 404);
   sessionKey = prev.session_key;
   if (prev.test || sessionContainsTest(sessionKey)) test = true;
   else if (test && sessionKey) sessionKey += '~test' + randomBytes(6).toString('hex');
  }
  sessionKey ||= `cli-${u.id}-${randomBytes(6).toString('hex')}`;

  const note = String(b.note || '').trim().slice(0, 300);
  const visitor = tierOf(u) === 'visitor';
  const friend = u.role !== 'owner' && !visitor;
  const head = requestHead(u, visitor);
  const doIt = friend ? DO_IT : '';
  const busy = friend ? busyText(u) : '';
  const testNote = test ? TEST_NOTE : '';
  const noteText = note ? `\n对方的任务说明（提交作业或记录时原样放进 note）：${note}` : '';
  const fileList = files.length ? `\n\n对方上传的文件：\n${files.map(f => '- ' + f).join('\n')}` : '';
  const full = `${head}${doIt}${busy}${testNote}${noteText}${fileList}\n\n${prompt}`;
  // The owner may pin the executor for one request (otherwise the main executor runs it).
  const executor = u.role === 'owner' && harnessOf(String(b.executor)) ? String(b.executor) : null;
  const origin = {
   platform: u.role === 'owner' ? 'dashboard' : 'cli', cli: true, cliUser: u.id, cliName: u.name,
   ...(note ? {note} : {}), ...(test ? {test: true} : {}), ...(executor ? {executor} : {}),
  };
  const title = ('命令行：' + prompt.replace(/\s+/g, ' ')).slice(0, 80);
  const id = await taskCreate(space, title, full, 'work', origin, !executor, sessionKey);
  if (executor) {
   db.prepare("UPDATE tasks SET executor=?,status='queued',approved=? WHERE id=?").run(executor, now(), id);
   const {spaceInit} = await import('../../core/tasks/scheduler.ts');
   await spaceInit(space);
  }
  return {id, space, files, executor: executor || mainHarness()};
 });

 const ownTask = (u: any, id: string) => {
  const t: any = db.prepare("SELECT * FROM tasks WHERE id LIKE ? AND json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1")
   .get(String(id).slice(0, 36) + '%', u.id);
  if (!t) throw fail('Request not found', 404);
  // A request the owner handed to another executor (owner_config executor task=this) is answered by the new task.
  let cur = t;
  for (let hop = 0; hop < 3; hop++) {
   const next = JSON.parse(cur.origin || '{}').handedTo;
   const n: any = next && db.prepare("SELECT * FROM tasks WHERE id=? AND json_extract(origin,'$.cliUser')=?").get(next, u.id);
   if (!n) break;
   cur = n;
  }
  return cur;
 };
 // Extensions may redact what goes back to a CLI user (e.g. internal platform names for friends).
 const view = (u: any, t: any) => ({
  id: t.id, title: t.title, status: t.status, created: t.created, updated: t.updated,
  nextWake: t.status === 'scheduled' ? t.next_wake : null,
  result: t.result ? cliRedact(u, String(t.result)) : null,
  error: t.error ? cliRedact(u, String(t.error)).slice(0, 800) : null,
 });
 // Progress the request sent while working (send_message, rounds that wait for a job), and hand-overs between executors.
 const messages = (u: any, t: any) => {
  const rows = db.prepare("SELECT id,kind,message,created FROM events WHERE task_id=? AND (kind='cli_message' OR (kind='progress' AND message LIKE '%接着做%')) ORDER BY id")
   .all(t.id) as any[];
  return rows.map(e => ({id: e.id, at: e.created, text: cliRedact(u, String(e.message))}));
 };

 app.get('/api/cli/tasks', async (req: any) => {
  const u = cliUser(req);
  const rows = db.prepare("SELECT * FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 ORDER BY created DESC LIMIT 15")
   .all(u.id) as any[];
  return rows.map(t => ({...view(u, t), result: t.result ? String(cliRedact(u, t.result)).slice(0, 120) : null}));
 });
 app.get('/api/cli/tasks/:id', async (req: any) => {
  const u = cliUser(req), t = ownTask(u, req.params.id);
  return {...view(u, t), messages: messages(u, t)};
 });
 app.post('/api/cli/tasks/:id/cancel', async (req: any) => {
  const u = cliUser(req), t = ownTask(u, req.params.id);
  if (!['queued', 'scheduled', 'running', 'awaiting_approval'].includes(t.status)) return {status: t.status};
  db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id=?").run(now(), t.id);
  await stopTask(t.id);
  event('progress', '命令行请求已取消', t.space_id, t.id);
  return {status: 'cancelled'};
 });
}
