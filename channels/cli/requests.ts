import {t as msg, getLocale} from '../../core/i18n/server.ts';
// The signed-in account and short requests (herald whoami / ask / status / cancel): the prompt a CLI request is sent
// with, inline files, and the request's progress and answer. Part of the CLI server (server.ts).
import {randomBytes} from 'node:crypto';
import {mkdirSync, writeFileSync, statSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {committedBytes, requireSpace, withQuotaLock} from './quota.ts';
import {db, now, event, publishTaskState, sessionContainsTest} from '../../core/store.ts';
import {taskCreate, stopTask} from '../../core/tasks/scheduler.ts';
import {harnessOf, mainHarness} from '../../core/harness.ts';
import {AGENT, OWNER, localTime} from '../../core/profile.mjs';
import {cliBusyText, cliPrompt, cliRedact, cliUserInfo} from '../../core/extensions.ts';
import {tierOf} from '../../core/access/index.ts';
import {GB, GUEST_FILE_CAP, MB, VISITOR_FILE_CAP, capOf, checkFileSize, checkRequestLimits, chownToWorker, cliUser, duBytes, ensureWorkspace, fail, inWorkspace, invalidateDuCache, maxActiveOf, requestsActive, requestsToday} from './accounts.ts';
/** Who is asking and what they may expect, by tier. */
function requestHead(u: any, visitor: boolean) {
 if (u.role === 'owner') return msg(
  '[CLI] {owner} sent this request from a terminal. Answer in this turn without scheduling a wake or long-term follow-up. For background work, return a reference ID so the owner can check it.',
  '【命令行短请求】{owner} 在终端发来的请求。本轮内给出答复，不安排后续唤醒或长期跟踪。后台长耗时工作提交后给出参考编号，供本人查询。',{owner:OWNER});
 if (visitor) return msg(
  '[CLI] Visitor {name} may ask questions, search for information and have their attachments read. Actions, resource access and file downloads require a member account. Explain these limits and refer upgrade requests to {owner}. Answer directly in text because visitors cannot retrieve generated files.',
  '【命令行短请求】来自 {owner} 的访客「{name}」。访客只能提问、查资料、搜网页和读取随附文件。执行操作、使用资源和下载文件需要成员账号，遇到这些请求请说明权限并提示联系 {owner} 升级。答案直接写在回复里，访客拿不到生成的文件。',{name:u.name,owner:OWNER});
 return msg('[CLI] Request from {name}, a CLI member. ', '【命令行短请求】来自命令行成员「{name}」。',{owner:OWNER,name:u.name}) + cliPrompt(u);
}
const doItNote = () => msg(
 '\nComplete the requested work where possible. For background work, include a reference and how to check progress. If blocked, identify the exact step and missing input.',
 '\n对方用命令行发请求，默认需要执行。能做的直接做完再答复，后台操作请提供标识和进度查询方法。做不了的说清卡在哪一步、缺什么。');
const testReminder = () => msg(
 '\n[Test] This is a test request for {agent}. Keep progress and confirmation prompts in the terminal. Do not write test data to the knowledge base or send messages or notifications to real users. Feishu read access and routine document and sheet edits are permitted.',
 '\n【功能测试】这是开发者对 {agent} 的测试请求。进展和待确认事项留在终端，测试内容不写进知识库。飞书可做读取及普通文档、表格编辑，请勿向真实用户投递消息或通知。',{agent:AGENT});

/** One line per other request in progress, with what it holds (extensions' cliBusy, e.g. pending transfers). */
function busyLine(t: any) {
 const title = String(t.title).replace(/^(?:命令行：|命令列：|CLI: )/, '').slice(0, 60);
 const holds = cliBusyText(t.id);
 return `- ${t.id.slice(0, 8)} [${t.status}] ${title}${holds ? ' · ' + holds : ''}`;
}
// Include in-flight requests for this account to avoid duplicate work.
function busyText(u: any) {
 const busy = db.prepare("SELECT id,title,status FROM tasks WHERE json_extract(origin,'$.cliUser')=? AND json_extract(origin,'$.cli')=1 AND status IN ('queued','running','scheduled','awaiting_approval') ORDER BY created")
  .all(u.id) as any[];
 if (!busy.length) return '';
 return msg('\n{n} other requests are in progress. Check their progress and /workspace/out before taking over to avoid duplicate work.\n','\n另有 {n} 个请求正在进行。请先检查执行进度和 /workspace/out 里的产物，避免重复执行。\n',{n:busy.length}) + busy.map(busyLine).join('\n');
}

const MAX_PROMPT_CHARS = 30000;
const MAX_INLINE_FILES = 20;
const MAX_UPLOADED_FILES = 50;

/** Files sent inline with the request (base64) land in the requester's workspace under inbox/<tag>/; returns their /workspace paths. */
function prepareInlineFiles(u:any, list:any[]) {
 if (list.length>MAX_INLINE_FILES) throw fail(msg('At most 20 files per request','每条请求最多附加 20 个文件'),400);
 const entries=new Map<string,Buffer>();
 let bytes=0;
 for (const f of list) {
  const name=String(f?.name||'').split(/[\\/]/).pop()!.replace(/[^\w.\-一-龥]/g,'_').slice(0,120);
  if (!name || name==='.' || name==='..' || typeof f.data!=='string') throw fail(msg('Invalid file','文件无效'),400);
  if (entries.has(name)) throw fail(msg('Duplicate attachment name: ','附件名称重复：')+name,400);
  const data=Buffer.from(f.data,'base64');
  checkFileSize(u,data.length);
  entries.set(name,data);
  bytes+=data.length;
 }
 return {entries,bytes};
}

function saveInlineFiles(u:any, space:string, tag:string, entries:Map<string,Buffer>) {
 const {base,abs:dir}=inWorkspace(u,'inbox/'+tag,false,u.role==='owner'?space:undefined);
 const inbox=join(base,'inbox');
 mkdirSync(inbox,{recursive:true,mode:0o770});
 mkdirSync(dir,{mode:0o770});
 try {
  for (const [name,data] of entries) {
   const path=join(dir,name);
   writeFileSync(path,data,{mode:0o660,flag:'wx'});
   chownToWorker(path);
  }
  chownToWorker(inbox);
  chownToWorker(dir);
  invalidateDuCache(base);
  return [...entries.keys()].map(name=>`/workspace/inbox/${tag}/${name}`);
 } catch(err) {
  rmSync(dir,{recursive:true,force:true});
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

// Match inside this account before resolving handovers. Never pick the first of two prefixes.
function ownTask(u: any, id: string) {
 if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,35}$/i.test(id)) throw fail(msg('Invalid request id',"请求编号无效"), 400);
 const matches = db.prepare(`SELECT * FROM tasks WHERE id LIKE ? AND json_extract(origin,'$.cliUser')=?
  AND json_extract(origin,'$.cli')=1 LIMIT 2`).all(id+'%',u.id) as any[];
 if (!matches.length) throw fail(msg('Request not found',"找不到请求"), 404);
 if (matches.length > 1) throw fail(msg('Ambiguous request id. Use a longer prefix from herald status --json.',"请求编号匹配多条记录，请用 herald status --json 查看并提供更长的编号。"), 409);
 let cur = matches[0];
 for (let hop = 0; hop < 3; hop++) {
  const next = JSON.parse(cur.origin || '{}').handedTo;
  const n: any = next && db.prepare("SELECT * FROM tasks WHERE id=? AND json_extract(origin,'$.cliUser')=?").get(next, u.id);
  if (!n) break;
  cur = n;
 }
 return cur;
}

function requestTarget(u: any, b: any) {
 if (u.role !== 'owner' && (b.space != null || b.executor != null)) {
  throw fail(msg('Only the owner can choose a scene or executor',"只有所有者能选择空间或执行器"), 403);
 }
 const prev = b.continue != null ? ownTask(u, b.continue) : null;
 const space = u.role === 'owner' ? String(b.space ?? prev?.space_id ?? 'private') : 'guest';
 if (prev && prev.space_id !== space) throw fail(msg('Continue in the original scene or start a new request',"请在原空间继续，或提交新请求"), 409);
 if (!db.prepare("SELECT id FROM spaces WHERE id=? AND kind!='shared'").get(space)) throw fail(msg('Unknown scene',"找不到该空间"), 400);
 const executor = b.executor != null ? String(b.executor) : null;
 if (executor !== null && !harnessOf(executor)) throw fail(msg('Unknown executor: ',"找不到执行器：") + executor, 400);
 return {space, executor, prev};
}

/** Short requests (herald ask / status / cancel). */
export function requestRoutes(app: any) {
 app.post('/api/cli/ask/prepare', async (req: any) => {
  const {space, prev} = requestTarget(cliUser(req), req.body || {});
  return {space, previousId: prev?.id};
 });
 app.post('/api/cli/ask', {bodyLimit: 80 * MB}, async (req: any) => {
  let u = cliUser(req);
  const b = req.body || {};
  const prompt = String(b.prompt || '').trim();
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) throw fail(msg('The request is empty or longer than 30,000 characters',"请求内容不能为空或超过 30,000 个字符"), 400);
  checkRequestLimits(u);

  const {space, executor, prev} = requestTarget(u, b);
  const uploaded = Array.isArray(b.uploaded) ? b.uploaded : [];
  if (uploaded.length + (Array.isArray(b.files) ? b.files.length : 0) > MAX_UPLOADED_FILES) {
   throw fail(msg('At most 50 attachments per request',"每条请求最多 50 个附件"), 400);
  }
  if (u.role === 'owner' && uploaded.length && (b.uploadSpace ?? 'private') !== space) {
   throw fail(msg('Attachments belong to another scene. Upload them again with the current CLI.',"附件属于其他空间，请用当前版本的 CLI 重新上传。"), 409);
  }
  let sessionKey: string | null = null, test = u.role === 'owner' && b.test === true;
  if (prev) {
   sessionKey = prev.session_key;
   if (JSON.parse(prev.origin).test || sessionContainsTest(sessionKey)) test = true;
   else if (test && sessionKey) sessionKey += '~test' + randomBytes(6).toString('hex');
  }
  sessionKey ||= `cli-${u.id}-${randomBytes(6).toString('hex')}`;

  // Uploaded files land in the requester's workspace under inbox/<tag>/.
  const tag = localTime().replace(/[-: ]/g, '').slice(2) + '-' + randomBytes(8).toString('hex');
  const inline=prepareInlineFiles(u,Array.isArray(b.files)?b.files:[]);
  const files:string[]=[];
  let workspaceWarn='';
  const acceptFiles=()=>{
   for (const x of uploaded) {
    const {abs,rel}=inWorkspace(u,String(x),true,u.role==='owner'?space:undefined);
    const st=statSync(abs);
    if (!st.isFile()) throw fail(msg('Expected an uploaded file: ','找不到已上传的文件：')+rel,400);
    if (files.includes('/workspace/'+rel)) throw fail(msg('Duplicate attachment: ','重复的附件：')+rel,400);
    checkFileSize(u,st.size);
    files.push('/workspace/'+rel);
   }
   if (inline.entries.size) files.unshift(...saveInlineFiles(u,space,tag,inline.entries));
  };
  if (u.role==='owner') acceptFiles();
  else {
   const base=ensureWorkspace(u);
   await withQuotaLock(base,async()=>{
    const used=await committedBytes(base);
    // A concurrent request or account change may have won while du ran.
    u=cliUser(req);
    checkRequestLimits(u);
    const cap=capOf(u);
    requireSpace(used,inline.bytes,cap);
    acceptFiles();
    if (used+inline.bytes>cap*0.8) {
     workspaceWarn=msg('Workspace usage: {used} GiB of {cap} GiB. Use herald files and herald rm to clear old files before reaching the limit.',
      '工作区已使用 {used} GiB（上限 {cap} GiB），请用 herald files 和 herald rm 清理旧文件，达到上限后会暂停新请求。',
      {used:((used+inline.bytes)/GB).toFixed(1),cap:cap/GB});
    }
   });
  }

  const note = String(b.note || '').trim().slice(0, 300);
  const visitor = tierOf(u) === 'visitor';
  const friend = u.role !== 'owner' && !visitor;
  const head = requestHead(u, visitor);
  const doIt = friend ? doItNote() : '';
  const busy = friend ? busyText(u) : '';
  const testNote = test ? testReminder() : '';
  const noteText = note ? msg('\nTask note: {note}','\n对方的任务说明：{note}',{note}) : '';
  const fileList = files.length ? msg('\n\nUploaded files\n','\n\n对方上传的文件\n') + files.map(f => '- ' + f).join('\n') : '';
  const full = `${head}${doIt}${busy}${testNote}${noteText}${fileList}\n\n${prompt}`;
  const origin = {
   platform: u.role === 'owner' ? 'dashboard' : 'cli', locale:getLocale(), cli: true, cliUser: u.id, cliName: u.name,
   ...(note ? {note} : {}), ...(test ? {test: true} : {}), ...(executor ? {executor} : {}),
  };
  const title = (msg('CLI: ', '命令行：') + prompt.replace(/\s+/g, ' ')).slice(0, 80);
  const id = await taskCreate(space, title, full, 'work', origin, !executor, sessionKey);
  if (workspaceWarn) event('cli_message', workspaceWarn, space, id);
  if (executor) {
   db.prepare("UPDATE tasks SET executor=?,status='queued',approved=? WHERE id=?").run(executor, now(), id);
   publishTaskState(id);
   const {spaceInit} = await import('../../core/tasks/scheduler.ts');
   await spaceInit(space);
  }
  return {id, space, files, executor: executor || mainHarness()};
 });

 // Extensions may redact what goes back to a CLI user (e.g. internal identifiers).
 const view = (u: any, t: any) => ({
  id: t.id, title: t.title, status: t.status, created: t.created, updated: t.updated,
  nextWake: t.status === 'scheduled' ? t.next_wake : null,
  result: t.result ? cliRedact(u, String(t.result)) : null,
  error: t.error ? cliRedact(u, String(t.error)).slice(0, 800) : null,
 });
 // Progress the request sent while working (send_message, rounds waiting for background work), and hand-overs between executors.
 const messages = (u: any, t: any) => {
  const rows = db.prepare("SELECT id,kind,message,created FROM events WHERE task_id=? AND (kind='cli_message' OR (kind='progress' AND (message LIKE '%接着做%' OR message LIKE '% is taking over.'))) ORDER BY id")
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
  if (!['queued', 'scheduled', 'running', 'awaiting_approval', 'paused'].includes(t.status)) return {status: t.status};
  db.prepare("UPDATE tasks SET status='cancelled',updated=? WHERE id=?").run(now(), t.id);
  publishTaskState(t.id);
  await stopTask(t.id);
  event('progress', msg('CLI request cancelled','命令行请求已取消'), t.space_id, t.id);
  return {status: 'cancelled'};
 });
}
