import {t as tr} from '../i18n/server.ts';
import {getLocale} from '../i18n/context.ts';
// What every broker route shares: the task behind a request (worker: token → task, fenced for CLI tasks), writes
// that run once (recorded), reads that taint the task with what they touched (tracked), the owner's chat app.
// Entry points: scheduleKey, worker, preloadRequestWorker, recorded, ownerConfig, tracked, trackedRecall.
import {setWho} from '../observe.ts';
import {randomBytes} from 'node:crypto';
import {writeFileSync, readFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, hash} from '../store.ts';
import {companyContext} from '../knowledge/company-context.ts';
import {recall} from '../knowledge/memory.ts';
import {guestBlock, hookBlock, taint} from '../access/index.ts';
import {peerSpaces} from '../access/disclosure.ts';
import {
 privateOriginAllowed,
 reverifyTask,
 type VerifiedWorker,
} from '../access/policy-engine.ts';

export {privateOriginAllowed};

const scheduleKeyPath = join(root, 'control', 'scheduler.key');
if (!existsSync(scheduleKeyPath)) writeFileSync(scheduleKeyPath, randomBytes(32).toString('base64url'), {mode: 0o600});
export const scheduleKey = readFileSync(scheduleKeyPath, 'utf8');

function httpError(message: string, statusCode: number, code?: string) {
 return Object.assign(new Error(message), {statusCode, code});
}

export type WorkerOptions = boolean | {allowCheckpoint?: boolean; fresh?: boolean; requireRunning?: boolean};
export type WorkerContext = VerifiedWorker & {locale: ReturnType<typeof getLocale>};
// Only carry the identity observed at request start across body parsing.
// Authorization, membership, origin and fences are checked on each use.
const requestIdentity = new WeakMap<object, {taskId:string;expectedAttempts:number;expectedSpaceId:string}>();

function extractBearerToken(req: any): string {
 const h = req?.headers?.['x-api-key'] || req?.headers?.authorization?.replace(/^Bearer /, '');
 return h ? String(h) : '';
}

const workerIdentity=db.prepare(`
 SELECT t.id,t.attempts,t.space_id,t.origin FROM worker_tokens w
 JOIN tasks t ON t.id=w.task_id AND t.space_id=w.space_id
 WHERE w.token=? AND w.expires>?`);

export function preloadRequestWorker(req:any) {
 const raw=extractBearerToken(req);
 const task=raw && workerIdentity.get(hash(raw),Date.now());
 if(!task)return null;
 const taskId=String(task.id);
 requestIdentity.set(req,{taskId,expectedAttempts:Number(task.attempts),expectedSpaceId:String(task.space_id)});
 setWho(req,'task:'+taskId.slice(0,8));
 return task;
}

export function worker(req: any, opts: WorkerOptions = false): WorkerContext {
 const allowCheckpoint = typeof opts === 'boolean' ? opts : Boolean(opts?.allowCheckpoint);
 const url = req.routeOptions?.url || String(req.url).split('?')[0];
 const verified = reverifyTask(
  {rawToken:extractBearerToken(req),...requestIdentity.get(req),requireRunning:typeof opts==='object'?opts.requireRunning:undefined},
  {allowCheckpoint,brokerLifecycleStatus:true},
 );
 const t = verified.rawTask;
 setWho(req, 'task:' + t.id.slice(0, 8));
 const fence = guestBlock(t, url, req.body) || hookBlock(t, url, req.body);
 if (fence) throw httpError(fence, 403, 'FENCE_BLOCKED');
 if (verified.envelope.origin.platform === 'web') {
  if (req.body?.spaceId && req.body.spaceId !== t.space_id) {
   throw httpError(tr("This web task may only access its own space.", "只能访问当前网页任务的空间"), 403, 'WEB_SPACE_MISMATCH');
  }
  if (url === '/transfer') {
   throw httpError(tr("Web tasks cannot switch to a chat session.", "网页任务不能转入聊天会话"), 403, 'WEB_TRANSFER_DENIED');
  }
 }
 return {...verified,locale:getLocale()};
}

export {recorded} from '../tasks/operations.ts';

export {ownerConfig} from '../conversation/owner-destination.ts';

function originOfTask(w: any): any {
 try { return JSON.parse(w?.task?.origin || '{}'); } catch { return {}; }
}
// The spaces a read touched, other than the task's own (and its configured peer spaces / shared).
function foreignSpaces(w: any, spaces: Set<string>) {
 const o = originOfTask(w);
 if (o.platform === 'web') return [...spaces].filter(x => x !== w.space_id);
 if (w.space_id === 'private' && o.globalGroup) {
  const ok = new Set(['shared', ...(o.configSpace ? peerSpaces(o.configSpace) : [])]);
  return [...spaces].filter(x => !ok.has(x));
 }
 const ok = new Set([w.space_id, 'shared', ...peerSpaces(w.space_id)]);
 return [...spaces].filter(x => x !== w.space_id && !ok.has(x) || (w.space_id === 'private' && x === 'private'));
}
function sameChatItem(o: any, x: any, taskId: string): boolean {
 if (!x || typeof x !== 'object') return false;
 if (x.id && (x.id === taskId || String(taskId).startsWith(String(x.id)))) return true;
 if (!o.chatId) return false;
 if (x.chat_id === o.chatId || x.chatId === o.chatId) return true;
 if (x.origin && String(x.origin).includes(o.chatId)) return true;
 return false;
}

// Every read of stored data marks the task with the spaces it touched.
export function tracked(w: any, fn: (w: any, b: any) => any, b: any) {
 const r = fn(w, b);
 const o = originOfTask(w);
 const spaces = new Set<string>();
 const visit = (x: any) => {
  if (Array.isArray(x)) x.forEach(visit);
  else if (x && typeof x === 'object') {
   if (typeof x.space_id === 'string' && !sameChatItem(o, x, w.task_id)) spaces.add(x.space_id);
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
 const o = originOfTask(w);
 const items = r.items || [r];
 const spaces = new Set<string>(
  items
   .filter((x: any) => x?.space_id && !sameChatItem(o, x, w.task_id) && !(o.globalGroup && x.space_id === 'private' && o.chatId && x.place && String(x.place).includes(String(o.chatId))))
   .map((x: any) => x.space_id),
 );
 taint(w.task_id, foreignSpaces(w, spaces));
 return r;
}
