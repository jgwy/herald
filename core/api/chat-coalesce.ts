// Web Chat message coalescing (Plan B):
//   1. Short-window burst debounce (default 2s, capped at 8s, skipped for commands / newSession)
//   2. Same-thread queued task batching (merges follow-up text & images into the queued turn)
//   3. Mid-run safe-window interrupt & rerun (cancels & supersedes a running task when no write
//      operations, external replies, questions, or mutating tool checkpoints have occurred yet),
//      with automatic fallback to `task_notices` live hand-over once outside the safe window.
// Mutating tools are resolved dynamically from the core write-tool set plus registered ExtensionTool.mutating.
import {cooldown, kick} from '../tasks/dispatch.ts';
import {APPROVAL_CODE, DECIDE_PLAIN, DECIDE_TASK} from '../conversation/owner-commands.ts';
import {tools as registeredTools} from '../extension-loader.ts';
import {t} from '../i18n/context.ts';

export const DEFAULT_WEB_DEBOUNCE_MS = 2000;
export const DEFAULT_WEB_DEBOUNCE_MAX_MS = 8000;
export const DEFAULT_WEB_SAFE_INTERRUPT_WINDOW_MS = 60_000;
export const WEB_COALESCE_MAX_CHARS = 12_000;
export const WEB_MAX_SUPERSEDE_CHAIN = 3;

const SLASH_CMD_RE = /^\/[a-zA-Z0-9_-]+/;
const CANCEL_CMD_RE = /(不要处理|别处理|不用处理|别做了|算了|取消刚才|停一下|先别做|忽略刚才|撤回刚才)|^(?:cancel|stop|never mind|nevermind|ignore (?:that|my last message))\b/i;
const NEW_TOPIC_CMD_RE = /^(换个话题|说个别的|另一件事|顺便问个别的|扯远了|新任务|帮我新|(?:new (?:topic|task)|another (?:question|task)|change of topic)\b)/i;

// Core built-in mutating / side-effect tool names (extension tools are checked dynamically via ExtensionTool.mutating).
export const CORE_MUTATING_TOOLS = new Set<string>([
 'write_file', 'write_to_file', 'edit_file', 'delete_file', 'remove_file', 'apply_patch',
 'multi_replace', 'multi_replace_file_content', 'replace_file', 'replace_file_content',
 'notebook_edit', 'NotebookEdit', 'Write', 'Edit', 'MultiEdit', 'Bash',
 'run_command', 'exec_command', 'bash', 'shell',
 'send_message', 'request_work', 'schedule_wake', 'transfer', 'unsend',
 'remember', 'owner_config', 'github', 'gitlab', 'git_remote', 'deploy', 'lark',
]);

const TOOL_NAME_TOKEN_RE = /"name"\s*:\s*"(?:mcp__[a-zA-Z0-9_-]+__)?([a-zA-Z0-9_-]+)"/g;
const PLAIN_TOOL_TOKEN_RE = /\b([a-zA-Z][a-zA-Z0-9_-]{2,63})\b/g;

export interface WebUserMessagePart {
 text: string;
 images: {url: string; name: string}[];
 created: string;
 kind?: 'initial' | 'burst' | 'queued' | 'amend' | 'notice';
}

export interface SafeInterruptSignals {
 operationsCount: number;
 outboxCount: number;
 questionsCount: number;
 checkpoints: {kind: string; text: string}[];
}

export type SafeInterruptResult =
 | {safe: true}
 | {
   safe: false;
   reason:
    | 'cross_channel'
    | 'expired'
    | 'chain_limit'
    | 'has_operations'
    | 'has_outbox'
    | 'has_questions'
    | 'has_mutating_checkpoint'
    | 'prompt_too_long';
  };

function envMs(name: string, fallback: number): number {
 const raw = process.env[name];
 if (raw === undefined || raw === '') return fallback;
 const n = Number(raw);
 return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function webDebounceMs(): number {
 return envMs('HERALD_WEB_DEBOUNCE_MS', DEFAULT_WEB_DEBOUNCE_MS);
}

export function webDebounceMaxMs(): number {
 return Math.max(webDebounceMs(), envMs('HERALD_WEB_DEBOUNCE_MAX_MS', DEFAULT_WEB_DEBOUNCE_MAX_MS));
}

export function webSafeInterruptWindowMs(): number {
 return envMs('HERALD_WEB_INTERRUPT_WINDOW_MS', DEFAULT_WEB_SAFE_INTERRUPT_WINDOW_MS);
}

/** True when a Web Chat input is an immediate control/command that should skip short-window debounce. */
export function isImmediateWebCommand(text: string): boolean {
 const s = String(text || '').trim();
 if (!s) return false;
 return SLASH_CMD_RE.test(s) || CANCEL_CMD_RE.test(s) || APPROVAL_CODE.test(s) || DECIDE_PLAIN.test(s) || DECIDE_TASK.test(s);
}

/** True when a follow-up in the same Web Chat thread should coalesce with a running turn rather than open a fresh topic. */
export function shouldMergeWithRunningWebTask(text: string, hasImages: boolean, explicitAmend = false): boolean {
 if (explicitAmend) return true;
 const s = String(text || '').trim();
 if (!s) return hasImages;
 if (SLASH_CMD_RE.test(s) || CANCEL_CMD_RE.test(s) || APPROVAL_CODE.test(s) || DECIDE_PLAIN.test(s) || DECIDE_TASK.test(s)) return false;
 if (NEW_TOPIC_CMD_RE.test(s)) return false;
 return true;
}

/** Dynamically determine whether a named tool is mutating (core write set or registered ExtensionTool.mutating). */
export function isMutatingToolName(name: string, args?: any): boolean {
 const raw = String(name || '').trim();
 if (!raw) return false;
 const normalized = raw.replace(/^mcp__[a-zA-Z0-9_-]+__/, '');
 if (CORE_MUTATING_TOOLS.has(raw) || CORE_MUTATING_TOOLS.has(normalized)) return true;
 const ext = registeredTools.get(normalized) || registeredTools.get(raw);
 if (ext?.tool?.mutating) {
  if (args === undefined) return true;
  try { return Boolean(ext.tool.mutating(args)); } catch { return true; }
 }
 return false;
}

/** Inspect checkpoints of a running task for any output or potentially mutating tool call. */
export function hasMutatingToolCheckpoint(checkpoints: {kind: string; text: string}[]): boolean {
 for (const cp of checkpoints) {
  const kind = String(cp?.kind || '').toLowerCase();
  if (kind === 'result' || kind.startsWith('result/') || kind === 'assistant' || kind.startsWith('assistant/')) return true;
  if (kind === 'tool' || kind === 'tool/call' || kind === 'tool/result') {
   const text = String(cp?.text || '');
   // Try structured JSON tool call payload first so extension `mutating(args)` can distinguish reads from writes.
   try {
    const parsed = JSON.parse(text);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    let sawStructured = false;
    for (const item of items) {
     if (item && typeof item === 'object' && typeof item.name === 'string') {
      sawStructured = true;
      const args = item.input ?? item.args ?? item.arguments;
      if (isMutatingToolName(item.name, args)) return true;
     }
    }
    if (sawStructured) continue;
   } catch {}
   for (const m of text.matchAll(TOOL_NAME_TOKEN_RE)) {
    if (isMutatingToolName(m[1])) return true;
   }
   for (const m of text.matchAll(PLAIN_TOOL_TOKEN_RE)) {
    if (isMutatingToolName(m[1])) return true;
   }
  }
 }
 return false;
}

/**
 * Decide whether a running task is still inside the safe window to be cleanly cancelled,
 * marked superseded, and re-run with the user's amended/merged prompt.
 */
export function evaluateSafeInterrupt(
 task: {
  prompt?: string;
  created?: string;
  run_started?: string | null;
  supersedeCount?: number;
  platform?: string;
 },
 incomingPromptLength: number,
 signals: SafeInterruptSignals,
 nowMs = Date.now(),
): SafeInterruptResult {
 if (task.platform !== undefined && task.platform !== 'dashboard') {
  return {safe: false, reason: 'cross_channel'};
 }
 if ((task.supersedeCount || 0) >= WEB_MAX_SUPERSEDE_CHAIN) {
  return {safe: false, reason: 'chain_limit'};
 }
 if (String(task.prompt || '').length + incomingPromptLength > WEB_COALESCE_MAX_CHARS) {
  return {safe: false, reason: 'prompt_too_long'};
 }
 if (signals.operationsCount > 0) return {safe: false, reason: 'has_operations'};
 if (signals.outboxCount > 0) return {safe: false, reason: 'has_outbox'};
 if (signals.questionsCount > 0) return {safe: false, reason: 'has_questions'};
 if (hasMutatingToolCheckpoint(signals.checkpoints)) {
  return {safe: false, reason: 'has_mutating_checkpoint'};
 }
 const windowMs = webSafeInterruptWindowMs();
 const startedMs = Date.parse(String(task.run_started || task.created || '')) || 0;
 if (startedMs > 0 && nowMs - startedMs > windowMs) {
  return {safe: false, reason: 'expired'};
 }
 return {safe: true};
}

/** Normalize stored `origin.webUserMessages` into an ordered list of displayable user bubbles. */
export function normalizeUserMessages(
 row: {created?: string},
 origin: Record<string, any>,
 fallbackUserText: string,
 fallbackImages: {url: string; name: string}[],
 isAuthResume = false,
): WebUserMessagePart[] {
 if (isAuthResume) return [];
 if (Array.isArray(origin.webUserMessages) && origin.webUserMessages.length > 0) {
  const parts: WebUserMessagePart[] = [];
  for (const item of origin.webUserMessages) {
   const text = String(item?.text || '').trim();
   const imgs = Array.isArray(item?.images)
    ? item.images
     .map((img: any) => ({url: String(img?.url || ''), name: String(img?.name || '')}))
     .filter((img: any) => img.url)
    : [];
   if (!text && !imgs.length) continue;
   parts.push({
    text,
    images: imgs,
    created: String(item?.created || row.created || ''),
    kind: item?.kind,
   });
  }
  if (parts.length > 0) return parts;
 }
 if (!fallbackUserText && !fallbackImages.length) return [];
 return [{
  text: fallbackUserText,
  images: fallbackImages,
  created: String(row.created || ''),
  kind: 'initial',
 }];
}

/** Build the unified prompt text from merged user message parts. */
export function buildMergedPrompt(parts: WebUserMessagePart[], opts?: {amended?: boolean}): string {
 const imagePrompt = t('Please look at my images and reply.', '请查看我发送的图片并回复。');
 const texts = parts
  .map(p => p.text.trim() || (p.images.length ? imagePrompt : ''))
  .filter(Boolean);
 if (!texts.length) return imagePrompt;
 if (texts.length === 1) return texts[0];
 if (opts?.amended) {
  const head = texts.slice(0, -1).join('\n\n');
  const tail = texts[texts.length - 1];
  const update = t('[The user added or revised their request. Give one reply based on the latest update.]',
   '【用户中途补充/修改，请以最新补充为准统一答复】');
  return `${head}\n\n${update}\n${tail}`;
 }
 return texts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Short-window debounce timer registry (backed by scheduler `cooldown`)
// ---------------------------------------------------------------------------

interface DebounceEntry {
 firstAt: number;
 timer: NodeJS.Timeout;
}

const activeDebounces = new Map<string, DebounceEntry>();

export function isWebDebouncing(taskId: string): boolean {
 return activeDebounces.has(taskId);
}

/** Arm or slide a task's short-window debounce timer (always `.unref()` so tests never hang). */
export function armWebDebounce(taskId: string, delayMs = webDebounceMs(), maxWaitMs = webDebounceMaxMs()): number {
 if (delayMs <= 0) {
  clearWebDebounce(taskId, true);
  return 0;
 }
 const existing = activeDebounces.get(taskId);
 const nowMs = Date.now();
 const firstAt = existing ? existing.firstAt : nowMs;
 if (existing) clearTimeout(existing.timer);
 const remainingMax = Math.max(0, firstAt + maxWaitMs - nowMs);
 const effectiveDelay = Math.min(delayMs, remainingMax);
 if (effectiveDelay <= 0) {
  activeDebounces.delete(taskId);
  cooldown.delete(taskId);
  kick();
  return 0;
 }
 cooldown.set(taskId, nowMs + effectiveDelay);
 const timer = setTimeout(() => {
  activeDebounces.delete(taskId);
  cooldown.delete(taskId);
  kick();
 }, effectiveDelay);
 timer.unref();
 activeDebounces.set(taskId, {firstAt, timer});
 return effectiveDelay;
}

/** Cancel a task's pending debounce timer; optionally release cooldown & kick scheduler immediately. */
export function clearWebDebounce(taskId: string, dispatchNow = false): boolean {
 const existing = activeDebounces.get(taskId);
 if (existing) {
  clearTimeout(existing.timer);
  activeDebounces.delete(taskId);
 }
 const hadCooldown = cooldown.delete(taskId);
 if (dispatchNow && (existing || hadCooldown)) kick();
 return Boolean(existing || hadCooldown);
}

/** Test helper: clear all pending debounce timers. */
export function resetWebDebounceForTests(): void {
 for (const [id, entry] of activeDebounces) {
  clearTimeout(entry.timer);
  cooldown.delete(id);
 }
 activeDebounces.clear();
}
