// QQ attachments: download URLs on the message, plus images sent just before the request (kept by qq.ts in qq_files).
//
// Entry point: preloadQQ(origin, home) — run before a task starts; returns the /session paths it downloaded.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {db, EARLIER_MS, writeFileIn} from '../../core/sdk.ts';
/** Per download: time limit and size cap. At most this many files from the message and earlier images each. */
const DOWNLOAD_TIMEOUT_MS = 30000, MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024, MAX_FILES = 6;
/** Anyone's images count as "just before" within 3 minutes (the sender's own within EARLIER_MS). */
const ANYONE_EARLIER_MS = 3 * 60e3;

/** The file name's extension (".png") when it has a plausible one, else `fallback`. */
const extOf = (name: string, fallback: string) => name && /\.[a-z0-9]{2,5}$/i.test(name) ? name.slice(name.lastIndexOf('.')) : fallback;
/** Downloads `url` into the session's downloads/ as `name` unless it is there already; false when it could not be fetched. */
async function fetchInto(home: string, name: string, url: string) {
 if (existsSync(join(home, 'downloads', name))) return true;
 try {
  const r = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)});
  if (!r.ok) return false;
  const b = Buffer.from(await r.arrayBuffer());
  if (b.length > MAX_DOWNLOAD_BYTES) return false;
  writeFileIn(home, 'downloads/' + name, b);
  return true;
 } catch { return false; }
}

export async function preloadQQ(origin: any, home: string) {
 const out: string[] = [];
 // Images sent just before the request: by the same person within 10 minutes, or by anyone within 3 (kept by qq.ts).
 let earlier: any[] = [];
 try {
  const at = Date.parse(origin.msgTime || '') || Date.now();
  earlier = db.prepare("SELECT * FROM qq_files WHERE app_id=? AND chat_id=? AND message_id!=? AND type LIKE 'image%' AND created<=? AND (created>=? AND sender_id=? OR created>=?) ORDER BY created DESC LIMIT 6")
   .all(
    origin.appId, origin.chatId, origin.messageId, new Date(at + 5e3).toISOString(),
    new Date(at - EARLIER_MS).toISOString(), origin.senderId, new Date(at - ANYONE_EARLIER_MS).toISOString(),
   ) as any[];
 } catch {}
 for (const f of earlier.reverse()) {
  const name = `qq-${String(f.message_id).slice(-8)}-${f.idx}${extOf(f.name, '.jpg')}`;
  if (!await fetchInto(home, name, f.url)) continue;
  out.push('/session/downloads/' + name);
 }
 const attachments = (origin.attachments || []).filter((a: any) => /^image|^video|^application|^text/.test(a.type) || !a.type.startsWith('voice')).slice(0, MAX_FILES);
 for (const [i, a] of attachments.entries()) {
  const name = `qq-${String(origin.messageId).slice(-8)}-${i}${extOf(a.name, a.type.startsWith('image') ? '.jpg' : '')}`;
  if (!await fetchInto(home, name, a.url)) continue;
  out.push('/session/downloads/' + name);
 }
 return out;
}
