import {t as msg} from '../../core/i18n/server.ts';
// Admission counts materialised bytes once via du and reserves only the part still to arrive.
// After an idle timeout or restart the next chunk must pass admission again.
import {GB, duBytes, fail} from './accounts.ts';

const uploadLocks = new Map<string, Promise<void>>();
export async function withUploadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
 const prev = uploadLocks.get(key) || Promise.resolve();
 let release!: () => void;
 const next = new Promise<void>(r => { release = r; });
 const chain = prev.then(() => next, () => next);
 uploadLocks.set(key, chain);
 await prev.catch(() => {});
 try {
  return await fn();
 } finally {
  release();
  if (uploadLocks.get(key) === chain) uploadLocks.delete(key);
 }
}

const IDLE_MS = 5 * 60_000;
type Reservation = {offset: number; total: number; cap: number; timer: NodeJS.Timeout};
const pending = new Map<string, Map<string, Reservation>>();

export function releaseUpload(base: string, rel: string, recursive = false) {
 const items = pending.get(base);
 if (!items) return;
 for (const [file, entry] of items) {
  if (file !== rel && !(recursive && file.startsWith(rel + '/'))) continue;
  clearTimeout(entry.timer);
  items.delete(file);
 }
 if (!items.size) pending.delete(base);
}

export function withQuotaLock<T>(base: string, fn: () => Promise<T>) {
 return withUploadLock('quota:' + base, fn);
}

/** Called inside the workspace lock. A usage probe may span awaits, writes may not. */
export async function committedBytes(base: string, replacing?: string) {
 let bytes = await duBytes(base, 30000, true);
 for (const [file, entry] of pending.get(base) || []) {
  if (file !== replacing) bytes += entry.total - entry.offset;
 }
 return bytes;
}

export function requireSpace(used:number, needed:number, cap:number) {
 if (used>=cap || needed>cap-used) {
  throw fail(msg('Workspace full or insufficient space. Used or reserved {used} GiB of {cap} GiB. Free space with herald rm before uploading.',
   '工作区已满或剩余空间不足。已用或预留 {used} GiB，上限 {cap} GiB。请先用 herald rm 删除旧文件再上传。',
   {used:(used/GB).toFixed(2),cap:cap/GB}),507);
 }
}

export async function writeWithinQuota(base: string, rel: string, offset: number, total: number, cap: number, write: () => number) {
 return withQuotaLock(base, async () => {
  const prev = pending.get(base)?.get(rel);
  if (!prev || prev.offset !== offset || prev.total !== total || prev.cap !== cap) {
   // A previously accepted suffix is replaced, never counted twice.
   const used = await committedBytes(base, rel);
   requireSpace(used,total-offset,cap);
  }
  releaseUpload(base, rel);
  const size = write();
  if (size < total) {
   const items = pending.get(base) || new Map<string, Reservation>();
   const timer = setTimeout(() => releaseUpload(base, rel), IDLE_MS);
   timer.unref();
   items.set(rel, {offset: size, total, cap, timer});
   pending.set(base, items);
  }
  return size;
 });
}
