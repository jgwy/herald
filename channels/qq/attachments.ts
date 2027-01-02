// QQ attachments: download URLs on the message, plus files/images sent just before the request (kept by qq.ts in qq_files).
//
// Entry point: preloadQQ(origin, home) — run before a task starts; returns the /session paths it downloaded.
import {lookup as dnsLookup} from 'node:dns/promises';
import {existsSync} from 'node:fs';
import {isIP} from 'node:net';
import {join} from 'node:path';
import {db, EARLIER_MS, writeFileIn} from '../../core/sdk.ts';
/** Per download: time limit and size cap. At most this many files in a burst or 24h lookback. */
const DOWNLOAD_TIMEOUT_MS = 30000, MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024, MAX_FILES = 12, MAX_BACKFILL_FILES = 20, MAX_TOTAL_BYTES = 60 * 1024 * 1024;
/** Earlier files from the same chat (anyone: 10 minutes normally; 24h when the user asks about earlier files/images). */
const ANYONE_EARLIER_MS = 10 * 60e3, BACKFILL_MS = 24 * 3600e3;
const ASKS_EARLIER_FILES = /文件|图片|照片|附件|files?|images?|photos?|attachments?|docx|pdf|xlsx|pptx|zip|jpg|png|汇总|核对|上(?:面|传)的?(?:文件|图|表|PPT)/i;

/** The file name's extension (".png") when it has a plausible one, else `fallback`. */
const extOf = (name: string, fallback: string) => name && /\.[a-z0-9]{2,5}$/i.test(name) ? name.slice(name.lastIndexOf('.')) : fallback;
/** Clean basename suffix so downloaded files remain recognizable while avoiding path traversal. */
const safeTag = (name: string) => {
 const base = String(name || '').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
 return base ? '-' + base : '';
};
function isBlockedIp(addr: string): boolean {
 const clean = addr.split('%', 1)[0].replace(/^\[|\]$/g, '').toLowerCase();
 const kind = isIP(clean);
 if (kind === 4) {
  const [a, b, c] = clean.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && (c === 0 || c === 2));
 }
 if (kind === 6) {
  if (clean === '::' || clean === '::1') return true;
  const v4dot = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4dot) return isBlockedIp(v4dot[1]);
  const v4hex = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4hex) { const hi = parseInt(v4hex[1], 16), lo = parseInt(v4hex[2], 16); return isBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
  if (/^f[cd]/.test(clean) || /^fe[89ab]/.test(clean) || /^ff/.test(clean)) return true;
  return false;
 }
 return true;
}
async function safeHttpsFetch(rawUrl: string, timeoutMs: number, maxRedirects = 3): Promise<Response> {
 let cur = rawUrl;
 for (let hop = 0; hop <= maxRedirects; hop++) {
  const u = new URL(cur);
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('Only https downloads without credentials are allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.internal') || host.endsWith('.local') || host === 'metadata.google.internal') {
   throw new Error('Blocked internal host');
  }
  if (isIP(host)) { if (isBlockedIp(host)) throw new Error('Blocked internal IP'); }
  else {
   const addrs = await dnsLookup(host, {all: true, verbatim: true});
   if (!addrs.length || addrs.some(a => isBlockedIp(a.address))) throw new Error('Blocked internal IP');
  }
  const r = await fetch(u.toString(), {redirect: 'manual', signal: AbortSignal.timeout(timeoutMs)});
  if (r.status >= 300 && r.status < 400) {
   await r.body?.cancel().catch(() => {});
   const loc = r.headers.get('location');
   if (!loc || hop === maxRedirects) throw new Error('Too many redirects');
   cur = new URL(loc, u).toString();
   continue;
  }
  return r;
 }
 throw new Error('Too many redirects');
}
async function readBodyWithLimit(r: Response, maxBytes: number): Promise<Buffer> {
 if (!r.body) return Buffer.alloc(0);
 const reader = r.body.getReader();
 const chunks: Uint8Array[] = [];
 let total = 0;
 try {
  for (;;) {
   const {done, value} = await reader.read();
   if (done) break;
   if (!value) continue;
   total += value.byteLength;
   if (total > maxBytes) {
    await reader.cancel().catch(() => {});
    throw new Error('Download exceeds byte limit');
   }
   chunks.push(value);
  }
 } finally {
  reader.releaseLock();
 }
 return Buffer.concat(chunks, total);
}
/** Downloads `url` into the session's downloads/ as `name` unless it is there already; returns bytes written (0 on skip/fail). */
async function fetchInto(home: string, name: string, url: string, budgetLeft: number): Promise<number> {
 if (existsSync(join(home, 'downloads', name))) return 1;
 if (budgetLeft <= 0) return 0;
 try {
  const r = await safeHttpsFetch(url, DOWNLOAD_TIMEOUT_MS, 3);
  if (!r.ok) { await r.body?.cancel().catch(() => {}); return 0; }
  const cap = Math.min(MAX_DOWNLOAD_BYTES, budgetLeft);
  const cl = Number(r.headers.get('content-length') || 0);
  if (cl && cl > cap) { await r.body?.cancel().catch(() => {}); return 0; }
  const b = await readBodyWithLimit(r, cap);
  writeFileIn(home, 'downloads/' + name, b);
  return b.length;
 } catch { return 0; }
}

export async function preloadQQ(origin: any, home: string, task?: any) {
 const out: string[] = [];
 let budget = MAX_TOTAL_BYTES;
 const promptText = String(task?.title || '') + '\n' + String(task?.prompt || '');
 const backfill = !origin?.implicit && ASKS_EARLIER_FILES.test(promptText);
 // Files and images sent before the request in the same chat (kept by qq.ts for 24h; non-voice only).
 let earlier: any[] = [];
 try {
  const at = Date.parse(origin.msgTime || '') || Date.now();
  const limit = backfill ? MAX_BACKFILL_FILES : origin?.implicit ? 6 : MAX_FILES;
  const windowMs = backfill ? BACKFILL_MS : ANYONE_EARLIER_MS;
  earlier = db.prepare("SELECT * FROM qq_files WHERE app_id=? AND chat_id=? AND message_id!=? AND type NOT LIKE 'voice%' AND created<=? AND (created>=? AND sender_id=? OR created>=?) ORDER BY created DESC LIMIT ?")
   .all(
    origin.appId, origin.chatId, origin.messageId, new Date(at + 5e3).toISOString(),
    new Date(at - Math.max(EARLIER_MS, windowMs)).toISOString(), origin.senderId, new Date(at - windowMs).toISOString(),
    limit,
   ) as any[];
 } catch {}
 for (const f of earlier.reverse()) {
  const ext = extOf(f.name, String(f.type || '').startsWith('image') ? '.jpg' : '');
  const name = `qq-${String(f.message_id).slice(-8)}-${f.idx}${safeTag(f.name)}${ext}`;
  const got = await fetchInto(home, name, f.url, budget);
  if (!got) continue;
  if (got > 1) budget -= got;
  out.push('/session/downloads/' + name);
 }
 const attachments = (origin.attachments || []).filter((a: any) => !String(a?.type || '').startsWith('voice')).slice(0, MAX_FILES);
 for (const [i, a] of attachments.entries()) {
  const ext = extOf(a.name, String(a.type || '').startsWith('image') ? '.jpg' : '');
  const name = `qq-${String(origin.messageId).slice(-8)}-${i}${safeTag(a.name)}${ext}`;
  const got = await fetchInto(home, name, a.url, budget);
  if (!got) continue;
  if (got > 1) budget -= got;
  out.push('/session/downloads/' + name);
 }
 return out;
}
