// What every broker route shares: the task behind a request (worker: token → task, fenced for CLI tasks), writes
// that run once (recorded), reads that taint the task with what they touched (tracked), the owner's chat app.
// Entry points: scheduleKey, worker, recorded, ownerConfig, tracked, trackedRecall.
import {setWho} from '../observe.ts';
import {randomBytes} from 'node:crypto';
import {botChannels} from '../channel.ts';
import {writeFileSync, readFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, getSetting, hash} from '../store.ts';
import {companyContext} from '../knowledge/company-context.ts';
import {recall} from '../knowledge/memory.ts';
import {fromHook, globalGroupAllowed, guestBlock, hookBlock, isSupervisor, taint} from '../access/index.ts';

const scheduleKeyPath = join(root, 'control', 'scheduler.key');
if (!existsSync(scheduleKeyPath)) writeFileSync(scheduleKeyPath, randomBytes(32).toString('base64url'), {mode: 0o600});
export const scheduleKey = readFileSync(scheduleKeyPath, 'utf8');

function httpError(message: string, statusCode: number) {
 return Object.assign(new Error(message), {statusCode});
}

// A private-space task started from a chat app still needs the global permission it was started under.
function privateOriginAllowed(origin: any) {
 const c = credential(origin.configSpace, origin.platform);
 return c?.enabled && (origin.globalGroup
  ? globalGroupAllowed(origin.configSpace, origin.platform, c, origin.chatId)
  : (origin.isPrivate
   && isSupervisor(origin.configSpace, origin.platform, c.appId)
   && origin.senderId === c.ownerId
   && origin.chatId === c.privateChatId));
}

export function worker(req: any, allowCheckpoint = false) {
 const h = req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer /, '');
 const w: any = h && db.prepare('SELECT * FROM worker_tokens WHERE token=? AND expires>?').get(hash(String(h)), Date.now());
 if (!w) throw httpError('无效执行授权', 401);
 const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(w.task_id);
 if (!t || (!allowCheckpoint && ['cancelled', 'paused', 'blocked'].includes(t.status))) throw httpError('任务已停止', 403);
 setWho(req, 'task:' + t.id.slice(0, 8));
 // The route the router matched (it decodes %xx), not the raw text: the fences below are allowlists of paths.
 const url = req.routeOptions?.url || String(req.url).split('?')[0];
 const fence = guestBlock(t, url, req.body) || hookBlock(t, url, req.body);
 if (fence) throw httpError(fence, 403);
 const origin = JSON.parse(t.origin);
 // A webhook's task (fromHook) has no chat whose permission could have changed; it is someone else's request anyway.
 if (t.space_id === 'private' && origin.platform !== 'dashboard' && !fromHook(origin)) {
  const allowed = privateOriginAllowed(origin);
  if (!allowed) throw httpError('此会话的全局权限已变更，请重新授权任务', 403);
 }
 return {...w, task: t};
}

export {recorded} from '../tasks/operations.ts';

export function ownerConfig(origin: any) {
 const space = origin.configSpace;
 if (space) {
  for (const kind of botChannels()) {
   const c = credential(space, kind);
   if (c?.enabled && (origin.platform === kind || !origin.platform || origin.platform === 'dashboard')) return {space, kind, config: c};
  }
 }
 const s = getSetting('supervisor');
 const c = s && credential(s.spaceId, s.kind);
 return c?.enabled ? {space: s.spaceId, kind: s.kind, config: c} : null;
}

// The spaces a read touched, other than the task's own (a private task is marked with every space, its own included).
function foreignSpaces(w: any, spaces: Set<string>) {
 return [...spaces].filter(x => x !== w.space_id || w.space_id === 'private');
}

// Every read of stored data marks the task with the spaces it touched.
export function tracked(w: any, fn: (w: any, b: any) => any, b: any) {
 const r = fn(w, b);
 const spaces = new Set<string>();
 const visit = (x: any) => {
  if (Array.isArray(x)) x.forEach(visit);
  else if (x && typeof x === 'object') {
   if (typeof x.space_id === 'string') spaces.add(x.space_id);
   if (Array.isArray(x.spaces)) x.spaces.forEach((s: any) => typeof s === 'string' && spaces.add(s));
   for (const k of ['messages', 'records', 'task']) if (x[k]) visit(x[k]);
  }
 };
 visit(r);
 if (b?.spaceId && fn === companyContext && b?.section !== 'spaces') spaces.add(String(b.spaceId));
 if (fn === companyContext && !b?.spaceId && b?.section && b.section !== 'spaces') spaces.add(w.space_id);
 taint(w.task_id, foreignSpaces(w, spaces));
 return r;
}

// recall marks the task with every scope it read, like any other cross-company read.
export function trackedRecall(w: any, b: any) {
 const r: any = recall(w, b);
 const spaces = new Set<string>((r.items || [r]).map((x: any) => x.space_id).filter(Boolean));
 taint(w.task_id, foreignSpaces(w, spaces));
 return r;
}
