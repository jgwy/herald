// Dashboard timestamps use the deployment time zone, including after sign-in or a locale switch.
import { brand } from './brand.ts';
import { createTranslator, getLocale } from './i18n.ts';
import messages from './locales/overview.ts';
import type { SpaceKind } from './types';

const tr = createTranslator(messages);

function createFormats(locale: string, timeZone: string) {
  const date = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone, ...options });
  return {
    locale, timeZone,
    timestamp: date({ month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    // Daily totals already carry a deployment-local YYYY-MM-DD. Keep that calendar date in every browser.
    day: new Intl.DateTimeFormat(locale, { timeZone: 'UTC', dateStyle: 'medium' }),
    shortDay: new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'numeric', day: 'numeric' }),
    today: date({ month: 'long', day: 'numeric', weekday: 'long' }),
    month: new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }),
    relative: new Intl.RelativeTimeFormat(locale),
    count: new Intl.NumberFormat(locale),
    rate: new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    currencies: new Map<string, Intl.NumberFormat>(),
  };
}

let cached: ReturnType<typeof createFormats> | undefined;
function formats() {
  const locale = getLocale();
  if (!cached || cached.locale !== locale || cached.timeZone !== brand.timeZone) {
    cached = createFormats(locale, brand.timeZone);
  }
  return cached;
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : formats().timestamp.format(t);
}

export function formatDay(day: string, short = false): string {
  const t = Date.parse(day);
  if (Number.isNaN(t)) return day;
  return (short ? formats().shortDay : formats().day).format(t);
}

export function relativeTime(iso?: string | null): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const minutes = Math.round((t - Date.now()) / 60000);
  if (!minutes) return tr('justNow');
  if (Math.abs(minutes) < 60) return formats().relative.format(minutes, 'minute');
  if (Math.abs(minutes) < 24 * 60) return formats().relative.format(Math.round(minutes / 60), 'hour');
  return formatTime(iso);
}

export const today = () => formats().today.format(Date.now());
export const currentMonth = () => formats().month.format(Date.now());
export const formatCount = (n: number) => formats().count.format(n);
export const formatRate = (rate?: number | null) =>
  rate == null || !Number.isFinite(rate) ? '—' : formats().rate.format(rate);

export function formatMoney(amount: number, currency = 'USD', digits = 2): string {
  const { locale, currencies } = formats();
  const key = currency + '/' + digits;
  let formatter = currencies.get(key);
  if (!formatter) {
    try {
      formatter = new Intl.NumberFormat(locale, {
        style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
      });
    } catch {
      return `${amount.toFixed(digits)} ${currency}`;
    }
    currencies.set(key, formatter);
  }
  return formatter.format(amount);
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
  queued: { get label() { return tr('queued'); }, tone: 'info' },
  scheduled: { get label() { return tr('scheduled'); }, tone: 'info' },
  running: { get label() { return tr('running'); }, tone: 'info' },
  complete: { get label() { return tr('complete'); }, tone: 'ok' },
  blocked: { get label() { return tr('blocked'); }, tone: 'bad' },
  awaiting_approval: { get label() { return tr('approvalPending'); }, tone: 'warn' },
  paused: { get label() { return tr('paused'); }, tone: 'muted' },
  cancelled: { get label() { return tr('cancelled'); }, tone: 'muted' },
};

export function taskStatus(status: string) {
  return TASK_STATUS[status] || { label: status, tone: 'muted' as Tone };
}

export { NEEDS_OWNER, needsOwnerAction } from './lib/task-view.ts';
export const ACTIVE = ['queued', 'scheduled', 'running'];

export const CATEGORY: Record<string, { label: string; hint: string }> = {
  task: { get label() { return tr('task'); }, get hint() { return tr('taskHint', { agent: brand.agent }); } },
  notable: { get label() { return tr('notable'); }, get hint() { return tr('notableHint', { agent: brand.agent }); } },
  listen: { get label() { return tr('listen'); }, get hint() { return tr('listenHint', { agent: brand.agent }); } },
  distill: { get label() { return tr('distill'); }, get hint() { return tr('distillHint'); } },
  silent: { get label() { return tr('silent'); }, get hint() { return tr('silentHint', { agent: brand.agent }); } },
};
/** Real work (and overheard messages Herald acted on) — what lists show by default. */
export const isMainTask = (t: { category?: string }) => !t.category || t.category === 'task' || t.category === 'notable';

export const CHECKPOINT_KIND: Record<string, string> = {
  get start() { return tr('start'); },
  get assistant() { return tr('assistant'); },
  get 'assistant/message'() { return tr('reply'); },
  get 'tool/call'() { return tr('command'); },
  get 'tool/result'() { return tr('result'); },
  get result() { return tr('result'); },
  get interrupted() { return tr('interrupted'); },
  get switch() { return tr('switched'); },
};

export const OUTBOX_KIND: Record<string, string> = {
  get message() { return tr('progress'); },
  get progress() { return tr('progress'); },
  get result() { return tr('result'); },
  get notice() { return tr('notice'); },
  get approval() { return tr('approvalRequest'); },
  get opapproval() { return tr('operationRequest'); },
  get ask() { return tr('ownerQuestion'); },
  get question() { return tr('ownerQuestion'); },
};

export const OUTBOX_STATUS: Record<string, string> = {
  get sent() { return tr('sent'); },
  get pending() { return tr('pending'); },
  get sending() { return tr('sending'); },
  get held() { return tr('held'); },
  get failed() { return tr('failed'); },
  get recalled() { return tr('recalled'); },
  get silent() { return tr('notSent'); },
  get blocked() { return tr('intercepted'); },
  get unknown() { return tr('unconfirmed'); },
};

export const SPACE_KIND: Record<SpaceKind, string> = {
  get private() { return tr('privateSpace'); },
  get shared() { return tr('sharedSpace'); },
  get company() { return tr('company'); },
  get guest() { return tr('cliVisitors'); },
};

export const PLATFORM: Record<string, string> = { get feishu() { return tr('feishu'); }, qq: 'QQ' };
