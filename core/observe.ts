// Request log and request ids: every HTTP request to the dashboard service and the broker leaves one JSON line in
// <data>/logs/access-<UTC date>.jsonl (kept LOG_DAYS days): when, request id, service, method, the route matched and the
// raw URL, status, milliseconds, client address, who it was (owner / cli:<user id> / task:<id> / -) and flags (a raw
// path that decodes to something else, a refused /api/ call). Every response carries X-Request-Id; error events quote it.
// Nothing secret is logged: no headers but User-Agent, no bodies, no query values of names that look like credentials.
import {appendFile, mkdir, readdir, unlink} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import type {FastifyInstance} from 'fastify';
import {root} from './store.ts';

const DIR = join(root, 'logs');
const LOG_DAYS = 30;
const SECRETISH = /(key|token|secret|password|passphrase|code|sig|signature|auth|claim|invite)/i;

/** A request id: the caller's X-Request-Id when it looks like one (a proxy's), else a fresh one. */
export function requestId(req: any): string {
 const given = String(req.headers?.['x-request-id'] || '');
 return /^[A-Za-z0-9._-]{8,64}$/.test(given) ? given : randomBytes(8).toString('hex');
}

/** Marks who made this request (called where the caller is authenticated). */
export function setWho(req: any, who: string) { if (req) req.heraldWho = who; }

/** The URL as logged: query values of credential-like names are replaced. */
function safeUrl(raw: string) {
 const [path, query] = String(raw).split('?');
 if (!query) return path.slice(0, 300);
 const q = query.split('&').map(p => { const [k] = p.split('='); return SECRETISH.test(decodeURIComponentSafe(k)) ? `${k}=…` : p; }).join('&');
 return (path + '?' + q).slice(0, 300);
}
function decodeURIComponentSafe(s: string) { try { return decodeURIComponent(s); } catch { return s; } }

let pending: string[] = [], flushing = false;
async function flush() {
 if (flushing || !pending.length) return;
 flushing = true;
 const lines = pending; pending = [];
 try {
  await mkdir(DIR, {recursive: true, mode: 0o700});
  await appendFile(join(DIR, `access-${new Date().toISOString().slice(0, 10)}.jsonl`), lines.join(''), {mode: 0o600});
 } catch (e: any) { console.error('[access log]', String(e?.message || e).slice(0, 200)); }
 flushing = false;
 if (pending.length) setImmediate(flush);
}

/** Deletes request logs older than LOG_DAYS. */
export async function pruneAccessLogs() {
 const cutoff = new Date(Date.now() - LOG_DAYS * 86400e3).toISOString().slice(0, 10);
 for (const f of await readdir(DIR).catch(() => [] as string[])) {
  const day = /^access-(\d{4}-\d\d-\d\d)\.jsonl$/.exec(f)?.[1];
  if (day && day < cutoff) await unlink(join(DIR, f)).catch(() => {});
 }
}

/** Adds request ids and the request log to one Fastify instance ('web' or 'broker'). */
export function observe(app: FastifyInstance, service: string) {
 app.addHook('onRequest', async (req: any, reply) => { reply.header('X-Request-Id', req.id); });
 app.addHook('onResponse', async (req: any, reply) => {
  const raw = String(req.url || '');
  const rawPath = raw.split('?')[0];
  const route = req.routeOptions?.url || '';
  const status = reply.statusCode;
  const flags: string[] = [];
  // %xx for a plain ASCII character (Chinese and other non-ASCII paths are encoded normally): an attempt to dodge a check.
  if (/%(?!20)[0-7][0-9a-f]/i.test(rawPath)) flags.push('encoded-path');
  if (/(^|\/)\.\.?(\/|$)|\/\//.test(rawPath)) flags.push('dot-path');
  if ((status === 401 || status === 403) && (route.startsWith('/api/') || rawPath.toLowerCase().includes('api'))) flags.push('refused');
  const line = {
   t: new Date().toISOString(), id: req.id, svc: service, m: req.method, route: route || null, url: safeUrl(raw), st: status,
   ms: Math.round(reply.elapsedTime ?? 0), ip: req.ip, ua: String(req.headers['user-agent'] || '').slice(0, 120),
   who: req.heraldWho || '-', ...(flags.length ? {flags} : {}),
  };
  pending.push(JSON.stringify(line) + '\n');
  if (pending.length === 1) setImmediate(flush);
 });
}
