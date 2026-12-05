// Formatting helpers and Chinese labels. All times are shown in the deployment's time zone (brand.timeZone).
import { brand } from './brand';

export function formatTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    timeZone: brand.timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

/** "刚刚", "5 分钟前", "3 小时前", else a date. */
export function relativeTime(iso?: string | null): string {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const minutes = Math.round((Date.now() - t) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} 小时前`;
  return formatTime(iso);
}

export function today(): string {
  return new Date().toLocaleDateString('zh-CN', { timeZone: brand.timeZone, month: 'long', day: 'numeric', weekday: 'long' });
}

export function currentMonth(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: brand.timeZone, year: 'numeric', month: '2-digit' }).format(new Date());
}

export function tokens(n: unknown): string {
  const v = Number(n) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return Math.round(v / 1e3) + 'k';
  return String(v);
}

export function bytes(n: number): string {
  if (n >= 1 << 20) return (n / (1 << 20)).toFixed(1) + ' MB';
  if (n >= 1 << 10) return Math.round(n / (1 << 10)) + ' KB';
  return n + ' B';
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export type Tone = 'ok' | 'warn' | 'bad' | 'muted' | 'info';

export const TASK_STATUS: Record<string, { label: string; tone: Tone }> = {
  queued: { label: '排队中', tone: 'info' },
  scheduled: { label: '定时唤醒', tone: 'info' },
  running: { label: '执行中', tone: 'info' },
  complete: { label: '已完成', tone: 'ok' },
  blocked: { label: '需要处理', tone: 'bad' },
  awaiting_approval: { label: '等待批准', tone: 'warn' },
  paused: { label: '已暂停', tone: 'muted' },
  cancelled: { label: '已取消', tone: 'muted' },
};

export function taskStatus(status: string) {
  return TASK_STATUS[status] || { label: status, tone: 'muted' as Tone };
}

export const NEEDS_OWNER = ['blocked', 'awaiting_approval'];
export const ACTIVE = ['queued', 'scheduled', 'running'];

export const CATEGORY: Record<string, { label: string; hint: string }> = {
  task: { label: '任务', get hint() { return `有人找 ${brand.agent} 办的事和问答。`; } },
  notable: { label: '重要信息', get hint() { return `旁听到的消息里，${brand.agent} 接了话或转告了本人的。`; } },
  listen: { label: '旁听', get hint() { return `没 @ ${brand.agent} 的消息：提到 ${brand.agent} 或本人，或在它参与过的话题里。看过了，没必要说话。`; } },
  distill: { label: '知识整理', hint: '把对话整理进知识库的后台任务。' },
  silent: { label: '静默', get hint() { return `重复送达、已有人处理等，${brand.agent} 看过后没有回复的。`; } },
};
/** Real work (and overheard messages Herald acted on) — what lists show by default. */
export const isMainTask = (t: { category?: string }) => !t.category || t.category === 'task' || t.category === 'notable';

export const CHECKPOINT_KIND: Record<string, string> = {
  start: '开始',
  assistant: '思考与调用',
  'assistant/message': '回复',
  'tool/call': '命令',
  'tool/result': '结果',
  result: '结果',
  interrupted: '中断',
  switch: '切换',
};

export const OUTBOX_KIND: Record<string, string> = {
  message: '过程消息', result: '结果', notice: '提示', approval: '审批请求', question: '向本人提问',
};

export const OUTBOX_STATUS: Record<string, string> = {
  sent: '已发送', pending: '待发送', sending: '发送中', blocked: '已拦截', unknown: '未确认',
};

export const SPACE_KIND: Record<string, string> = {
  private: '仅本人',
  shared: '共享知识',
  company: '公司',
};

export const PLATFORM: Record<string, string> = { feishu: '飞书', qq: 'QQ' };
