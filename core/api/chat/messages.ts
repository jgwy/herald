// Web Chat message submission with 3-layer coalescing (debounce, queued merge, safe-window interrupt/notice).
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {db, event, now} from '../../store.ts';
import {t} from '../../i18n/server.ts';
import type {Locale} from '../../i18n/shared.ts';
import {OWNER} from '../../profile.mjs';
import {awaitingApproval, createDashboardTask} from '../web-task.ts';
import {running} from '../../tasks/lifecycle.ts';
import {stopTask, taskCreate} from '../../tasks/scheduler.ts';
import {getActor, type Actor} from '../../auth/guard.ts';
import {
 WEB_COALESCE_MAX_CHARS,
 armWebDebounce,
 buildMergedPrompt,
 clearWebDebounce,
 evaluateSafeInterrupt,
 isImmediateWebCommand,
 isWebDebouncing,
 normalizeUserMessages,
 shouldMergeWithRunningWebTask,
 webDebounceMs,
 type WebUserMessagePart,
} from '../chat-coalesce.ts';
import {
 defaultTitle, ensureThreadAccess, extractUserText, fail, parseOrigin, requireMainThread, resolveChatSpace, resolveMainSession,
} from './threads.ts';
import {saveWebUploadImages} from './uploads.ts';

const messageSchema = z.object({
  text: z.string().trim().max(40000).default(''),
  spaceId: z.string().optional(),
  mode: z.enum(['work', 'qa']).optional(),
  newSession: z.boolean().optional(),
  amend: z.boolean().optional(),
  replaceLast: z.boolean().optional(),
  silent: z.boolean().optional(),
  targetTaskId: z.string().trim().max(120).optional(),
  images: z.array(z.object({
   name: z.string().trim().max(120).optional(),
   mime: z.string().trim().max(60),
   dataUrl: z.string().max(14_000_000),
  })).max(6).optional(),
 });
export type WebChatInput = z.input<typeof messageSchema>;

export interface WebChatDelivery {
 ok: boolean;
 taskId: string;
 threadId: string;
 spaceId: string;
 sessionKey: string;
 images: {url: string; name: string}[];
 coalesced: false | 'notice' | 'debounce' | 'queued' | 'superseded';
 awaitingApproval?: boolean;
 noticeReason?: string;
 supersededTaskId?: string;
 debounceMs?: number;
}

export async function sendMessage(actor: Actor, id: string, input: WebChatInput): Promise<WebChatDelivery> {
 const req = {actor};
 const p = messageSchema.parse(input || {});

 const incomingImages = p.images || [];
 if (!p.text && !incomingImages.length) throw fail('请输入消息或附带图片', 400);

 let spaceId: string;
 let sessionKey: string;
 let sharedBase = '';
 let sideTitle = '';
 let titleKind: string | null = null;
 let replyLocale: Locale | null = null;
 let generation = '';

 if (id === 'main') {
  requireMainThread(req, 'write');
  spaceId = resolveChatSpace(req, p.spaceId, 'write');
  const resolved = resolveMainSession(spaceId, !!p.newSession);
  sessionKey = resolved.sessionKey;
  sharedBase = resolved.sessionBase;
 } else {
  const thread: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
  if (!thread) throw fail('会话不存在', 404);
  ensureThreadAccess(req, thread, 'write');
  spaceId = String(thread.space_id);
  if (p.spaceId && p.spaceId !== spaceId) throw fail('切换空间请新建对话', 409);
  if (thread.shared) {
   if (p.newSession && thread.user_id !== actor.userId && !actor.isOwner) throw fail('只有对话创建者或所有者可以重置上下文',403);
   generation = p.newSession ? randomBytes(16).toString('hex') : thread.session_key;
   // A fresh executor session for each turn prevents reuse across people, grants and private questions.
   sessionKey = 'web-team-' + randomBytes(16).toString('hex');
  } else sessionKey = p.newSession ? `${thread.session_key}-${randomBytes(2).toString('hex')}` : thread.session_key;
  replyLocale = thread.reply_locale;
  const isDefaultTitle = defaultTitle(thread);
  titleKind = isDefaultTitle ? (p.text ? 'message' : 'images') : thread.title_kind;
  const fallbackTitle = incomingImages.length ? `图片对话（${incomingImages.length}张）` : thread.title;
  sideTitle = isDefaultTitle ? (p.text || fallbackTitle).replace(/\s+/g, ' ').slice(0, 28) : thread.title;
 }

 const mode = p.mode || 'work';
 const ts = now();
 const promptText = p.text || t('Please look at my images and reply.','请查看我发送的图片并回复。');
 const immediate = Boolean(p.newSession) || isImmediateWebCommand(p.text);
 const {userId} = actor;
 const isOwner = actor.isOwner && !generation;
 const webPlatform = isOwner ? 'dashboard' : 'web';

 // Approval belongs to the approved prompt. Member follow-ups must go through taskCreate
 // even when their previous turn is still queued or running. A shared DM session is also
 // not a Web turn: it has a different reply destination.
 const active: any = isOwner && !p.newSession && db.prepare(
  `SELECT id, prompt, status, mode, origin, session_key, created, run_started, attempts FROM tasks
   WHERE space_id=? AND session_key=? AND json_extract(origin,'$.webThread')=?
     AND json_extract(origin,'$.platform')='dashboard'
     AND json_extract(origin,'$.userId')=? AND json_extract(origin,'$.isOwner')=1
     AND COALESCE(json_extract(origin,'$.superseded'),0)=0
     AND COALESCE(json_extract(origin,'$.hideFromMainChat'),0)=0
     AND COALESCE(json_extract(origin,'$.authAutoResume'),0)=0
     AND approved IS NOT NULL
   ORDER BY created DESC, rowid DESC LIMIT 1`,
 ).get(spaceId, sessionKey, id, userId);
 if (p.targetTaskId && p.targetTaskId !== active?.id) throw fail('目标消息已经变化，请刷新后重试', 409);
 if (immediate && active?.status === 'queued' && isWebDebouncing(active.id)) {
  clearWebDebounce(active.id, true);
 }

 const canMerge = !immediate && active && active.mode === mode
  && (parseOrigin(active.origin).replyLocale ?? null) === replyLocale
  && shouldMergeWithRunningWebTask(p.text, incomingImages.length > 0, p.amend || p.replaceLast);
 // When startTask has already taken its snapshot, a queued-row edit would not reach the worker.
 const queued = canMerge && active.status === 'queued' && !active.attempts && !running.has(active.id);
 const inFlight = canMerge && active.status === 'running';
 let noticeReason = '';
 if (inFlight) {
  const verdict = evaluateSafeInterrupt(
   {...active, prompt: p.replaceLast ? '' : active.prompt,
    supersedeCount: Number(parseOrigin(active.origin).supersedeCount || 0), platform: webPlatform},
   promptText.length,
   {
    operationsCount: Number((db.prepare('SELECT COUNT(*) AS c FROM operations WHERE task_id=?').get(active.id) as any).c),
    outboxCount: Number((db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE task_id=? AND status!='silent'").get(active.id) as any).c),
    questionsCount: Number((db.prepare('SELECT COUNT(*) AS c FROM questions WHERE task_id=?').get(active.id) as any).c),
    checkpoints: db.prepare('SELECT kind, text FROM checkpoints WHERE task_id=? ORDER BY id').all(active.id) as {kind: string; text: string}[],
   },
  );
  if (!verdict.safe) noticeReason = verdict.reason;
  if (db.prepare('SELECT 1 FROM task_notices WHERE task_id=? LIMIT 1').get(active.id)) noticeReason ||= 'has_notices';
 }
 if (p.replaceLast && (!(queued || inFlight) || noticeReason)) throw fail('当前消息已无法替换，请发送新消息', 409);

 const savedImages = saveWebUploadImages(spaceId, incomingImages);
 const publicImages = savedImages.map(({url, name}) => ({url, name}));
 const title = (p.text || t('[Images × {count}]','[图片 × {count}]',{count:savedImages.length})).replace(/\s+/g, ' ').slice(0, 60);
 if (id !== 'main') {
  db.prepare('UPDATE web_threads SET title=?, title_kind=?, session_key=?, updated=? WHERE id=?')
   .run(sideTitle, titleKind, generation || sessionKey, ts, id);
 }

 // Only short, text-only additions fit the live tool-result channel. Larger inputs need a
 // worker with their own full prompt and staged files if a safe rerun is no longer possible.
 const liveNotice = noticeReason && !savedImages.length && promptText.length <= 3000;
 if (queued || (inFlight && (!noticeReason || liveNotice))) {
  const previous = parseOrigin(active.origin);
  const previousImages = Array.isArray(previous.webImages) ? previous.webImages : [];
  const parts = normalizeUserMessages(active, previous, extractUserText(active, previous), previousImages);
  const last = p.replaceLast ? parts.pop() : undefined;
  const debouncing = isWebDebouncing(active.id);
  const part: WebUserMessagePart = {
   text: p.text,
   images: last && !savedImages.length ? last.images : publicImages,
   created: ts,
   kind: liveNotice ? 'notice' : p.replaceLast || inFlight ? 'amend' : debouncing ? 'burst' : 'queued',
  };
  parts.push(part);
  const mergedPrompt = buildMergedPrompt(parts, {amended: !p.replaceLast && (inFlight || p.amend)});
  const mergedText = parts.map(item => item.text).filter(Boolean).join('\n\n');
  // Project files from the final bubbles so a replacement cannot leave hidden stale images.
  const refs = new Set(parts.flatMap(item => item.images.map(img => img.url)));
  const images = [...previousImages, ...savedImages].filter(img => refs.has(img.url));
  const merged: Record<string, any> = {...previous, webUserText: mergedText, webUserMessages: parts};
  if (isOwner && p.silent) merged.silent = true;
  if (images.length) {
   merged.hasImages = true;
   merged.webImages = images;
  }
  const mergedTitle = (mergedText || title).replace(/\s+/g, ' ').slice(0, 60);
  const result = {ok: true, taskId: active.id, threadId: id, spaceId, sessionKey, images: publicImages};

  if (liveNotice) {
   const noticeText = t('[Follow-up in this chat. Incorporate it into a single reply.]\n{name}: {message}',
    '【同一会话的新补充 · 请合并消化，统一答复，不要重复发两条】\n{name}：{message}',
    {name:actor.displayName || OWNER || t('User','用户'), message:promptText});
   const origin = {
    platform: webPlatform, isOwner, ownerDM: isOwner, isPrivate: isOwner, userId,
    webThread: id, replyLocale, webUserText: p.text, webUserMessages: [part], sessionBase: sharedBase || undefined,
    ...(isOwner && merged.silent ? {silent: true} : {}),
   };
   const payload = JSON.stringify({space: spaceId, title, prompt: promptText, mode, origin, approved: ts});
   db.prepare('INSERT INTO task_notices(task_id,from_task,text,created,payload) VALUES(?,NULL,?,?,?)')
    .run(active.id, noticeText, ts, payload);
   db.prepare("UPDATE tasks SET origin=?, updated=? WHERE id=? AND status='running'")
    .run(JSON.stringify(merged), ts, active.id);
   event('progress', t('Sent the follow-up to the running task.', '新补充已交给运行中的任务'), spaceId, active.id);
   return {...result, coalesced: 'notice', noticeReason};
  }

  if (mergedPrompt.length <= WEB_COALESCE_MAX_CHARS && images.length <= 6) {
   if (queued) {
    db.prepare("UPDATE tasks SET title=?, prompt=?, origin=?, updated=? WHERE id=? AND status='queued'")
     .run(mergedTitle, mergedPrompt, JSON.stringify(merged), ts, active.id);
    if (debouncing) armWebDebounce(active.id);
    event('progress', t('Added the new message to the queued task.', '新消息已合并进排队任务'), spaceId, active.id);
    return {...result, coalesced: debouncing ? 'debounce' : 'queued'};
   }
   const cancelled = db.prepare("UPDATE tasks SET status='cancelled', result='', error='', origin=json_set(origin,'$.superseded',json('true')), updated=? WHERE id=? AND status='running'")
    .run(ts, active.id);
   if (cancelled.changes > 0) {
    db.prepare('DELETE FROM worker_tokens WHERE task_id=?').run(active.id);
    const next = {...merged, supersedes: active.id, supersedeCount: Number(previous.supersedeCount || 0) + 1};
    const newTaskId = await taskCreate(spaceId, mergedTitle, mergedPrompt, mode, next, isOwner, sessionKey);
    armWebDebounce(newTaskId);
    db.prepare("UPDATE tasks SET origin=json_set(origin,'$.supersededBy',?) WHERE id=?")
     .run(newTaskId, active.id);
    void stopTask(active.id).catch(() => {});
    event('progress', t('Started a new turn with the follow-up and stopped the previous turn.', '已将补充合并至新轮次并停止旧轮次'), spaceId, newTaskId);
    return {...result, taskId: newTaskId, supersededTaskId: active.id, coalesced: 'superseded'};
   }
   // The active task completed before cancellation could take effect: fall through and create a fresh turn.
  }
  if (p.replaceLast) throw fail('替换后内容超过合并上限，请另发一条消息', 409);
 }

 const initialPart: WebUserMessagePart = {
  text: p.text,
  images: publicImages,
  created: ts,
  kind: 'initial',
 };
 const origin: Record<string, any> = {
  platform: webPlatform,
  isOwner,
  ownerDM: isOwner,
  isPrivate: isOwner,
  userId,
  webThread: id,
  replyLocale,
  webUserText: p.text,
  webUserMessages: [initialPart],
 };
 if (generation) {
  origin.sharedThread = true;
  origin.threadGeneration = generation;
  origin.senderName = actor.displayName;
 }
 if (savedImages.length) {
  origin.hasImages = true;
  origin.webImages = savedImages;
 }
 if (sharedBase) origin.sessionBase = sharedBase;
 if (isOwner && p.silent) origin.silent = true;
 const delayMs = immediate || !isOwner ? 0 : webDebounceMs();
 const taskId = await createDashboardTask(actor, spaceId, title, promptText, mode, origin, sessionKey);
 if (delayMs > 0) armWebDebounce(taskId, delayMs);
 event('chat', t('Web chat · {title}','前台对话：{title}',{title}), spaceId, taskId);
 return {
  ok: true,
  taskId,
  coalesced: false,
  awaitingApproval: awaitingApproval(taskId),
  debounceMs: delayMs,
  threadId: id,
  spaceId,
  sessionKey,
  images: publicImages,
 };
}

export function registerMessageRoutes(app: FastifyInstance) {
 const handleSendMessage = (req: any) => {
  const actor = getActor(req);
  if (!actor) throw fail('请先登录',401);
  return sendMessage(actor, req.params.id, req.body);
 };
 app.post('/api/chat/threads/:id/messages', {bodyLimit: 26 * 1024 * 1024}, handleSendMessage);
 app.post('/api/chat/threads/:id/send', {bodyLimit: 26 * 1024 * 1024}, handleSendMessage);
}
