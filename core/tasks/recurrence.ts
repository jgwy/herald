import {t as tr} from '../i18n/context.ts';
// Structured recurrence rules for scheduled tasks (daily / weekly / monthly / interval)
// plus a best-effort legacy inference helper so recurring reminders do not stop silently
// when a model forgets to call schedule_wake at the end of a round.
import {localTime, tzOffset} from '../profile.mjs';

export type Recurrence =
 | {kind: 'daily', times: string[], until?: string}
 | {kind: 'weekly', days: number[], times: string[], until?: string}
 | {kind: 'monthly', days: number[], times: string[], until?: string}
 | {kind: 'interval', hours: number, until?: string};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (msg: string) => Object.assign(new Error(msg), {statusCode: 400});

function normTimes(raw: any): string[] {
 if (!Array.isArray(raw) || !raw.length) throw fail(tr("recurrence.times must be a nonempty array of HH:MM times.", "recurrence.times 必须是非空的 HH:MM 数组"));
 const out = [...new Set(raw.map(x => String(x || '').trim()))].sort();
 if (out.length > 12 || out.some(t => !TIME_RE.test(t))) throw fail(tr("Provide up to 12 recurrence.times values in HH:MM format.", "recurrence.times 格式须为 HH:MM（最多 12 个）"));
 return out;
}

function normDays(raw: any, lo: number, hi: number, label: string): number[] {
 if (!Array.isArray(raw) || !raw.length) throw fail(tr("recurrence.days must be a nonempty array ({label}).", "recurrence.days 必须是非空数组（{label}）", {label}));
 const out = [...new Set(raw.map(x => Math.floor(Number(x))))].sort((a, b) => a - b);
 if (out.length > 31 || out.some(d => !Number.isInteger(d) || d < lo || d > hi)) {
  throw fail(tr("recurrence.days must fall between {lo} and {hi} ({label}).", "recurrence.days 取值须在 {lo}–{hi}（{label}）", {lo, hi, label}));
 }
 return out;
}

function normUntil(raw: any): string | undefined {
 if (raw === undefined || raw === null || raw === '') return undefined;
 const s = String(raw).trim();
 if (!DATE_RE.test(s)) throw fail(tr("Use YYYY-MM-DD for recurrence.until.", "recurrence.until 格式须为 YYYY-MM-DD"));
 return s;
}

/** Validate and normalize a recurrence rule supplied to POST /schedule. */
export function validateRecurrence(raw: any): Recurrence {
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail(tr("recurrence must be an object.", "recurrence 必须是对象"));
 const kind = String(raw.kind || '');
 const until = normUntil(raw.until);
 if (kind === 'daily') return {kind: 'daily', times: normTimes(raw.times), ...(until ? {until} : {})};
 if (kind === 'weekly') return {kind: 'weekly', days: normDays(raw.days, 0, 6, tr("0=Sunday to 6=Saturday", "0=周日..6=周六")), times: normTimes(raw.times), ...(until ? {until} : {})};
 if (kind === 'monthly') return {kind: 'monthly', days: normDays(raw.days, 1, 31, '1..31'), times: normTimes(raw.times), ...(until ? {until} : {})};
 if (kind === 'interval') {
  const hours = Number(raw.hours);
  if (!Number.isFinite(hours) || hours < 0.5 || hours > 720) throw fail(tr("recurrence.hours must be between 0.5 and 720.", "recurrence.hours 须在 0.5–720 之间"));
  return {kind: 'interval', hours, ...(until ? {until} : {})};
 }
 throw fail(tr("recurrence.kind must be daily, weekly, monthly or interval.", "recurrence.kind 仅支持 daily、weekly、monthly、interval"));
}

function localParts(ms: number) {
 const off = tzOffset(new Date(ms)) * 60e3;
 const d = new Date(ms + off);
 return {y: d.getUTCFullYear(), m: d.getUTCMonth(), date: d.getUTCDate(), dow: d.getUTCDay(), off};
}

function localToIso(y: number, m: number, date: number, hh: number, mm: number, offMs: number): string {
 return new Date(Date.UTC(y, m, date, hh, mm, 0, 0) - offMs).toISOString();
}

function withinUntil(iso: string, until?: string): boolean {
 if (!until) return true;
 return localTime(new Date(iso), 10) <= until;
}

/** Compute the strictly next ISO UTC timestamp after `fromMs` (with a 60s safety margin), or null if past `until`. */
export function nextOccurrence(rec: Recurrence, fromMs = Date.now()): string | null {
 if (!rec || typeof rec !== 'object') return null;
 const minMs = fromMs + 60e3;
 const {y, m, date, off} = localParts(fromMs);
 if (rec.kind === 'interval') {
  const nextIso = new Date(fromMs + Math.max(0.5, Number(rec.hours) || 24) * 3600e3).toISOString();
  return withinUntil(nextIso, rec.until) ? nextIso : null;
 }
 const times = [...new Set(rec.times || [])].sort();
 if (!times.length) return null;
 if (rec.kind === 'daily') {
  for (let delta = 0; delta <= 2; delta++) {
   for (const t of times) {
    const [hh, mm] = t.split(':').map(Number);
    const iso = localToIso(y, m, date + delta, hh, mm, off);
    if (Date.parse(iso) > minMs) return withinUntil(iso, rec.until) ? iso : null;
   }
  }
  return null;
 }
 if (rec.kind === 'weekly') {
  const days = new Set(rec.days || []);
  for (let delta = 0; delta <= 14; delta++) {
   const d = new Date(Date.UTC(y, m, date + delta));
   if (!days.has(d.getUTCDay())) continue;
   for (const t of times) {
    const [hh, mm] = t.split(':').map(Number);
    const iso = localToIso(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm, off);
    if (Date.parse(iso) > minMs) return withinUntil(iso, rec.until) ? iso : null;
   }
  }
  return null;
 }
 if (rec.kind === 'monthly') {
  const days = [...new Set(rec.days || [])].sort((a, b) => a - b);
  for (let dm = 0; dm <= 3; dm++) {
   const first = new Date(Date.UTC(y, m + dm, 1));
   const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
   for (const day of days) {
    if (day > lastDay) continue;
    for (const t of times) {
     const [hh, mm] = t.split(':').map(Number);
     const iso = localToIso(first.getUTCFullYear(), first.getUTCMonth(), day, hh, mm, off);
     if (Date.parse(iso) > minMs) return withinUntil(iso, rec.until) ? iso : null;
    }
   }
  }
  return null;
 }
 return null;
}

/** Extract unique HH:MM times mentioned in a legacy recurring task title/prompt. */
function extractTimes(text: string): string[] {
 const times = new Set<string>();
 for (const m of text.matchAll(/(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g)) {
  const h = String(Number(m[1])).padStart(2, '0');
  const min = m[2];
  times.add(`${h}:${min}`);
 }
 return [...times].sort();
}

/** Best-effort inference for older recurring tasks that lack structured `origin.recurrence`. */
export function inferLegacyNextWake(task: {title?: string, prompt?: string}, fromMs = Date.now()): string | null {
 const title = String(task?.title || '');
 const prompt = String(task?.prompt || '');
 const wakePart = prompt.includes('【唤醒】') ? prompt.split('【唤醒】').slice(1).join('\n') : '';
 const hay = `${title}\n${wakePart}`;
 // Respect explicit end dates like "到12.27" or "截止 2026-12-20" — don't extend past them blindly.
 const untilIso = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(title);
 if (untilIso && localTime(new Date(fromMs), 10) >= untilIso[1]) return null;
 const untilMd = /(?:到|至|截止)\s*(?:(\d{1,2})[.月/](\d{1,2}))/.exec(title);
 let until: string | undefined;
 if (untilMd) {
  const year = localParts(fromMs).y;
  until = `${year}-${String(Number(untilMd[1])).padStart(2, '0')}-${String(Number(untilMd[2])).padStart(2, '0')}`;
  if (localTime(new Date(fromMs), 10) > until) return null;
 }
 if (/每天|每日|日报/.test(hay)) {
  const times = extractTimes(hay);
  if (times.length) return nextOccurrence({kind: 'daily', times, ...(until ? {until} : {})}, fromMs);
  return null;
 }
 if (/每周|周报/.test(hay)) {
  const dow = localParts(fromMs).dow;
  const times = extractTimes(hay);
  if (times.length) return nextOccurrence({kind: 'weekly', days: [dow], times, ...(until ? {until} : {})}, fromMs);
  return nextOccurrence({kind: 'interval', hours: 24 * 7, ...(until ? {until} : {})}, fromMs);
 }
 if (/每月|月报/.test(hay)) {
  const day = localParts(fromMs).date;
  const times = extractTimes(hay);
  if (times.length) return nextOccurrence({kind: 'monthly', days: [day], times, ...(until ? {until} : {})}, fromMs);
  return null;
 }
 return null;
}
