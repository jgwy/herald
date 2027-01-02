// Wide orthogonal SDK primitives for extensions:
// 1. runReadOnlyContainer: isolated, network-disabled, read-only container execution against a task's /session or /workspace.
// 2. createScopedHttpProxy: streaming, backpressured, ticket-scoped HTTP proxy with origin/path allowlists and header injection.
// 3. createExtensionStore: namespaced SQLite KV persistence with atomic transactional read-modify-write.
// 4. recordExtensionAudit: redacted, space-scoped structured audit logging.
import {execFile} from 'node:child_process';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type {AddressInfo} from 'node:net';
import {posix} from 'node:path';
import type {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {redact} from '../broker/ops.ts';
import {sessionHome, workspaceOf} from '../container/files.ts';
import {instance} from '../instance.ts';
import {db, event, now} from '../store.ts';

// ---------------------------------------------------------------------------
// 1. Read-only isolated container execution
// ---------------------------------------------------------------------------

const WORKER_UID = 10001;
const MIN_MEMORY_MB = 16;
const MAX_MEMORY_MB = 512;
const DEFAULT_MEMORY_MB = 128;
const MIN_PIDS_LIMIT = 16;
const MAX_PIDS_LIMIT = 128;
const DEFAULT_PIDS_LIMIT = 64;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_MAX_BUFFER_BYTES = 1024;
const MAX_MAX_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;

const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,200}$/;
const NAME_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/;
const CONTAINER_PATH_RE = /^\/(session|workspace)(?:\/[\w.@+-]+)*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_ENV_KEY_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|AUTH|COOKIE|CREDENTIAL|MASTER_KEY|HERALD_KEY|HERALD_KEY)/i;
const DOCKER_UNAVAILABLE_RE = /Cannot connect to the Docker daemon|Is the docker daemon running|permission denied while trying to connect to the Docker daemon|Unable to find image|No such image|Error response from daemon/i;

export type ReadOnlyContainerMount = 'session' | 'workspace';

export interface ReadOnlyContainerCommand {
 name: string;
 dockerArgs: string[];
 hostMount: string;
 containerMount: '/session' | '/workspace';
 containerWorkdir?: string;
 timeoutMs: number;
 maxBufferBytes: number;
}

export type ReadOnlyContainerResult =
 | {ok: true; code: number; stdout: string; stderr: string}
 | {ok: false; kind: 'timeout' | 'docker_unavailable'; message: string};

export type ReadOnlyContainerRunner = (input: ReadOnlyContainerCommand) => Promise<ReadOnlyContainerResult>;

export interface ReadOnlyContainerOptions {
 /** Live task record used to resolve the host mount directory (`/session` or `/workspace`). */
 task: any;
 /** Which task root to mount read-only (`'session'` or `'workspace'`). Inferred from `workdir` when omitted. */
 mount?: ReadOnlyContainerMount;
 /** Optional container working directory under `/session` or `/workspace` (strictly validated against traversal). */
 workdir?: string;
 /** Local Docker image reference (always launched with `--pull=never`). */
 image: string;
 /** Command and arguments passed directly to the container entrypoint (no shell interpolation). */
 cmd: readonly string[];
 /** Optional non-secret static environment variables; host `process.env` is never inherited. */
 env?: Record<string, string>;
 /** Memory cap in MiB (clamped to 16..512, default 128). */
 memoryMb?: number;
 /** PID limit (clamped to 16..128, default 64). */
 pidsLimit?: number;
 /** Timeout in ms (clamped to 1000..60000, default 30000). */
 timeoutMs?: number;
 /** Max stdout/stderr buffer in bytes (clamped to 1024..1048576, default 262144). */
 maxBufferBytes?: number;
 /** Optional sanitized prefix for the ephemeral container name. */
 namePrefix?: string;
 /** Optional runner injection for unit tests without a Docker daemon. */
 runner?: ReadOnlyContainerRunner;
}

function badArg(message: string): Error & {statusCode: number; retrySafe: boolean} {
 return Object.assign(new Error(message), {statusCode: 400, retrySafe: true});
}

function clampFiniteInt(raw: number | undefined, fallback: number, min: number, max: number, label: string): number {
 if (raw === undefined) return fallback;
 if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
  throw badArg(`${label} must be a positive finite number`);
 }
 return Math.min(max, Math.max(min, Math.trunc(raw)));
}

/** Validates options and builds locked `docker run` arguments for an isolated read-only container. */
export function buildReadOnlyContainerArgs(opts: ReadOnlyContainerOptions): ReadOnlyContainerCommand {
 if (!opts || typeof opts !== 'object') throw badArg('Container options are required');
 if (!opts.task || typeof opts.task !== 'object' || !opts.task.space_id) {
  throw badArg('A valid task record is required');
 }
 const image = String(opts.image || '').trim();
 if (!IMAGE_RE.test(image) || image.includes('..')) {
  throw badArg('Invalid container image name');
 }
 if (!Array.isArray(opts.cmd) || opts.cmd.length === 0) {
  throw badArg('cmd must be a non-empty argument list');
 }
 const cmd: string[] = [];
 for (const part of opts.cmd) {
  if (typeof part !== 'string' || part.includes('\0')) throw badArg('Invalid command argument');
  cmd.push(part);
 }
 if (!cmd[0]) throw badArg('cmd[0] must be non-empty');

 let containerWorkdir: string | undefined;
 let inferredMount: ReadOnlyContainerMount | undefined;
 if (opts.workdir !== undefined) {
  const raw = String(opts.workdir);
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.includes('..')) {
   throw badArg('workdir must be a clean path under /session or /workspace');
  }
  const trimmed = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  const normalized = posix.normalize(trimmed);
  const parts = normalized.split('/').filter(Boolean);
  const rootSeg = parts[0];
  if (
   (rootSeg !== 'session' && rootSeg !== 'workspace')
   || parts.some(p => p === '.' || p === '..')
   || !CONTAINER_PATH_RE.test(normalized)
   || normalized !== trimmed
  ) {
   throw badArg('workdir must be under /session or /workspace without path traversal');
  }
  containerWorkdir = normalized;
  inferredMount = rootSeg;
 }

 const mount: ReadOnlyContainerMount = opts.mount ?? inferredMount ?? 'workspace';
 if (mount !== 'session' && mount !== 'workspace') {
  throw badArg('mount must be "session" or "workspace"');
 }
 if (inferredMount && inferredMount !== mount) {
  throw badArg(`workdir "${containerWorkdir}" does not match mount "${mount}"`);
 }

 const containerMount: '/session' | '/workspace' = mount === 'workspace' ? '/workspace' : '/session';
 const hostMount = mount === 'workspace' ? workspaceOf(opts.task) : sessionHome(opts.task);
 if (!hostMount || hostMount.includes('\0')) throw badArg('Unable to resolve task mount path');

 const memoryMb = clampFiniteInt(opts.memoryMb, DEFAULT_MEMORY_MB, MIN_MEMORY_MB, MAX_MEMORY_MB, 'memoryMb');
 const pidsLimit = clampFiniteInt(opts.pidsLimit, DEFAULT_PIDS_LIMIT, MIN_PIDS_LIMIT, MAX_PIDS_LIMIT, 'pidsLimit');
 const timeoutMs = clampFiniteInt(opts.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, 'timeoutMs');
 const maxBufferBytes = clampFiniteInt(opts.maxBufferBytes, DEFAULT_MAX_BUFFER_BYTES, MIN_MAX_BUFFER_BYTES, MAX_MAX_BUFFER_BYTES, 'maxBufferBytes');

 const prefix = opts.namePrefix !== undefined ? String(opts.namePrefix).trim() : `${instance.prefix}-sdk-ro`;
 if (!NAME_PREFIX_RE.test(prefix)) throw badArg('Invalid container namePrefix');
 const name = `${prefix}-${randomBytes(6).toString('hex')}`;

 const envArgs: string[] = ['-e', 'HOME=/tmp'];
 if (opts.env !== undefined) {
  if (!opts.env || typeof opts.env !== 'object' || Array.isArray(opts.env)) {
   throw badArg('env must be a plain string record');
  }
  for (const [k, v] of Object.entries(opts.env)) {
   if (!ENV_KEY_RE.test(k) || FORBIDDEN_ENV_KEY_RE.test(k)) {
    throw badArg(`Disallowed container environment variable: ${k}`);
   }
   if (typeof v !== 'string' || v.includes('\0') || v.includes('\n') || v.includes('\r')) {
    throw badArg(`Invalid value for environment variable: ${k}`);
   }
   if (k === 'HOME') continue;
   envArgs.push('-e', `${k}=${v}`);
  }
 }

 const dockerArgs: string[] = [
  'run',
  '--pull=never',
  '--rm',
  '--init',
  '--name', name,
  '--network', 'none',
  '--read-only',
  '--cap-drop', 'ALL',
  '--security-opt', 'no-new-privileges',
  '--user', `${WORKER_UID}:${WORKER_UID}`,
  '--memory', `${memoryMb}m`,
  '--pids-limit', String(pidsLimit),
  '-v', `${hostMount}:${containerMount}:ro`,
  ...(containerWorkdir ? ['-w', containerWorkdir] : []),
  ...envArgs,
  image,
  ...cmd,
 ];

 return {
  name,
  dockerArgs,
  hostMount,
  containerMount,
  containerWorkdir,
  timeoutMs,
  maxBufferBytes,
 };
}

function execReadOnlyContainer(input: ReadOnlyContainerCommand): Promise<ReadOnlyContainerResult> {
 if (!existsSync(input.hostMount)) {
  return Promise.resolve({ok: true, code: 128, stdout: '', stderr: 'mount root does not exist'});
 }
 return new Promise(resolve => {
  execFile('docker', input.dockerArgs, {
   encoding: 'utf8',
   timeout: input.timeoutMs,
   maxBuffer: input.maxBufferBytes,
  }, (err: any, stdout, stderr) => {
   const out = String(stdout || '');
   const errText = String(stderr || '');
   if (!err) {
    resolve({ok: true, code: 0, stdout: out, stderr: errText});
    return;
   }
   if (err.killed || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || err.signal === 'SIGKILL') {
    execFile('docker', ['rm', '-f', input.name], () => {});
    resolve({ok: false, kind: 'timeout', message: errText || String(err.message || 'timed out')});
    return;
   }
   const exitCode = typeof err.code === 'number' ? err.code : null;
   if (
    err.code === 'ENOENT' || err.code === 'EACCES'
    || exitCode === 125 || exitCode === 126 || exitCode === 127
    || DOCKER_UNAVAILABLE_RE.test(errText)
   ) {
    resolve({ok: false, kind: 'docker_unavailable', message: errText || String(err.message || 'docker unavailable')});
    return;
   }
   resolve({ok: true, code: exitCode ?? 1, stdout: out, stderr: errText});
  });
 });
}

/** Runs a command inside an ephemeral, network-disabled, read-only container mounted to a task's `/session` or `/workspace`. */
export async function runReadOnlyContainer(opts: ReadOnlyContainerOptions): Promise<ReadOnlyContainerResult> {
 const built = buildReadOnlyContainerArgs(opts);
 if (opts.runner) return opts.runner(built);
 return execReadOnlyContainer(built);
}

// ---------------------------------------------------------------------------
// 2. Streaming ticket-scoped HTTP proxy
// ---------------------------------------------------------------------------

const DEFAULT_PROXY_CONCURRENCY = 8;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
const MIN_TICKET_TTL_MS = 500;
const MAX_TICKET_TTL_MS = 3_600_000;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HOP_BY_HOP_HEADERS = new Set([
 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
 'te', 'trailers', 'transfer-encoding', 'upgrade',
]);
const DEFAULT_FORWARD_HEADERS = new Set([
 'accept', 'accept-encoding', 'content-type', 'content-length', 'content-encoding',
 'user-agent', 'if-none-match', 'if-modified-since', 'range',
]);
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface ScopedProxyInspectContext {
 method: string;
 path: string;
 targetUrl: URL;
 headers: http.IncomingHttpHeaders;
 req: http.IncomingMessage;
 signal: AbortSignal;
}

export type ScopedProxyInspectResult =
 | void
 | {allow: true; targetUrl?: URL; extraHeaders?: Record<string, string>; bodyStream?: Readable}
 | {allow: false; statusCode?: number; reason?: string};

export interface ScopedProxyTicketSpec {
 /** Ticket lifetime in milliseconds (500..3600000). */
 ttlMs: number;
 /** Maximum number of accepted requests for this ticket (defaults to 1 = single-use). */
 maxUses?: number;
 /** Allowed upstream origins (e.g. `['https://api.example.com']`). First origin is the default target for relative paths. */
 allowedOrigins: readonly string[];
 /** Optional pathname allowlist (exact string, trailing `/` or `/*` prefix, or RegExp tested against decoded pathname). */
 allowedPaths?: readonly (string | RegExp)[];
 /** Allowed HTTP methods (defaults to `['GET', 'HEAD']`). */
 allowedMethods?: readonly string[];
 /** Upstream-only headers injected on every forwarded request (never exposed to the client). */
 injectHeaders?: Record<string, string>;
 /** Optional allowlist of client request header names forwarded upstream (case-insensitive). */
 forwardHeaders?: readonly string[];
 /** Optional dynamic re-authorization check invoked on each request. */
 authorized?: () => boolean;
 /** Optional hook invoked after auth/origin/path/method validation and before opening the upstream connection. */
 onInspect?: (ctx: ScopedProxyInspectContext) => ScopedProxyInspectResult | Promise<ScopedProxyInspectResult>;
 /** Max redirects for GET/HEAD within `allowedOrigins` and `allowedPaths` (default 0). */
 maxRedirects?: number;
}

export interface ScopedProxyTicketHandle {
 readonly token: string;
 readonly proxyUrl: string;
 readonly expiresAt: number;
 revoke(): void;
}

export interface ScopedHttpProxyOptions {
 /** Listen host (defaults to `'127.0.0.1'`). */
 host?: string;
 /** Listen port (defaults to `0` for an OS-assigned ephemeral port). */
 port?: number;
 /** Maximum concurrent proxied requests (defaults to `8`). */
 maxConcurrent?: number;
 /** Upstream socket timeout in ms (defaults to `120000`). */
 upstreamTimeoutMs?: number;
 /** Optional error callback for server/upstream errors. */
 onError?: (err: Error) => void;
}

export interface ScopedHttpProxyHandle {
 readonly host: string;
 readonly port: number;
 readonly url: string;
 issueTicket(spec: ScopedProxyTicketSpec): ScopedProxyTicketHandle;
 activeTicketCount(): number;
 inFlightCount(): number;
 /** Redacts active ticket tokens, injected secret headers, and token-like patterns from output text. */
 sanitize(text: string): string;
 close(): Promise<void>;
}

type ActiveTicket = {
 id: string;
 token: string;
 tokenBuf: Buffer;
 defaultOrigin: string;
 allowedOrigins: Set<string>;
 allowedPaths: readonly (string | RegExp)[] | null;
 allowedMethods: Set<string>;
 injectHeaders: Record<string, string>;
 forwardHeaders: Set<string>;
 authorized?: () => boolean;
 onInspect?: ScopedProxyTicketSpec['onInspect'];
 maxRedirects: number;
 maxUses: number;
 uses: number;
 expiresAt: number;
 expiryTimer: NodeJS.Timeout;
 controllers: Set<AbortController>;
 revoked: boolean;
};

function extractProxyTicket(req: http.IncomingMessage): Buffer | null {
 const direct = req.headers['x-proxy-ticket'];
 if (typeof direct === 'string' && direct.trim()) {
  return Buffer.from(direct.trim(), 'utf8');
 }
 const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
 if (!auth) return null;
 const bearer = auth.match(/^Bearer\s+(\S+)$/i);
 if (bearer) return Buffer.from(bearer[1], 'utf8');
 const basic = auth.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
 if (basic) {
  try {
   const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
   const idx = decoded.indexOf(':');
   if (idx >= 0) {
    const pass = decoded.slice(idx + 1);
    if (pass) return Buffer.from(pass, 'utf8');
   }
  } catch {
   return null;
  }
 }
 return null;
}

function normalizeAllowedOrigins(rawOrigins: readonly string[]): {defaultOrigin: string; set: Set<string>} {
 if (!Array.isArray(rawOrigins) || rawOrigins.length === 0) {
  throw badArg('allowedOrigins must be a non-empty array of http(s) origins');
 }
 const set = new Set<string>();
 let defaultOrigin = '';
 for (const raw of rawOrigins) {
  let u: URL;
  try { u = new URL(String(raw)); } catch { throw badArg(`Invalid origin: ${raw}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
   throw badArg(`Origin must use http or https: ${raw}`);
  }
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) {
   throw badArg(`Origin must not include path, query, hash, or credentials: ${raw}`);
  }
  if (!defaultOrigin) defaultOrigin = u.origin;
  set.add(u.origin);
 }
 return {defaultOrigin, set};
}

function parseSafeTargetUrl(req: http.IncomingMessage, defaultOrigin: string): URL | null {
 const explicitTarget = typeof req.headers['x-proxy-target'] === 'string' ? req.headers['x-proxy-target'].trim() : '';
 const rawUrl = explicitTarget || String(req.url || '');
 if (!rawUrl || rawUrl.length > 4096 || /[\x00-\x1f\x7f\s#\\]/.test(rawUrl)) return null;
 if (rawUrl.includes('..') || ENCODED_TRAVERSAL_RE.test(rawUrl)) return null;

 let url: URL;
 try {
  if (rawUrl.startsWith('/')) {
   if (rawUrl.startsWith('//')) return null;
   url = new URL(rawUrl, defaultOrigin);
  } else {
   url = new URL(rawUrl);
  }
 } catch {
  return null;
 }
 if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
 if (url.username || url.password) return null;
 let decodedPath: string;
 try { decodedPath = decodeURIComponent(url.pathname); } catch { return null; }
 if (decodedPath.includes('\0') || decodedPath.includes('\\') || decodedPath.includes('..') || decodedPath.includes('//')) {
  return null;
 }
 return url;
}

function pathAllowed(pathname: string, rules: readonly (string | RegExp)[] | null): boolean {
 if (!rules || rules.length === 0) return true;
 let decoded: string;
 try { decoded = decodeURIComponent(pathname); } catch { return false; }
 for (const rule of rules) {
  if (rule instanceof RegExp) {
   rule.lastIndex = 0;
   if (rule.test(decoded)) return true;
  } else if (typeof rule === 'string' && rule.length > 0) {
   if (rule.endsWith('*')) {
    if (decoded.startsWith(rule.slice(0, -1))) return true;
   } else if (rule.endsWith('/')) {
    if (decoded.startsWith(rule)) return true;
   } else if (decoded === rule) {
    return true;
   }
  }
 }
 return false;
}

function discardUpstreamResponse(res: http.IncomingMessage) {
 res.resume();
 res.destroy();
}

function openStreamingUpstream(
 target: URL,
 method: string,
 headers: Record<string, string>,
 bodyStream: Readable | null,
 timeoutMs: number,
 signal: AbortSignal,
): Promise<{upReq: http.ClientRequest; upRes: http.IncomingMessage}> {
 return new Promise((resolve, reject) => {
  if (signal.aborted) {
   bodyStream?.destroy();
   reject(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
   return;
  }
  const mod = target.protocol === 'https:' ? https : http;
  let settled = false;
  const finishErr = (err: any) => {
   if (settled) return;
   settled = true;
   signal.removeEventListener('abort', onAbort);
   reject(err);
  };
  const upReq = mod.request(target, {method, headers, timeout: timeoutMs}, upRes => {
   if (settled) {
    discardUpstreamResponse(upRes);
    return;
   }
   settled = true;
   if (signal.aborted) {
    discardUpstreamResponse(upRes);
    reject(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
    return;
   }
   const onAbortAfterResp = () => {
    upRes.destroy();
    upReq.destroy();
    bodyStream?.destroy();
   };
   signal.addEventListener('abort', onAbortAfterResp, {once: true});
   upRes.once('close', () => {
    signal.removeEventListener('abort', onAbortAfterResp);
    signal.removeEventListener('abort', onAbort);
   });
   resolve({upReq, upRes});
  });

  const onAbort = () => {
   bodyStream?.destroy();
   const abortErr = Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'});
   upReq.destroy(abortErr);
   finishErr(abortErr);
  };
  signal.addEventListener('abort', onAbort, {once: true});
  upReq.on('timeout', () => {
   bodyStream?.destroy();
   upReq.destroy(new Error('Upstream request timed out'));
  });
  upReq.on('error', finishErr);

  if (bodyStream) {
   void pipeline(bodyStream, upReq).catch(err => {
    upReq.destroy();
    finishErr(err);
   });
  } else {
   upReq.end();
  }
 });
}

/** Creates a streaming, ticket-scoped HTTP reverse proxy with strict origin/path allowlists and backpressure. */
export async function createScopedHttpProxy(opts: ScopedHttpProxyOptions = {}): Promise<ScopedHttpProxyHandle> {
 const bindHost = opts.host ?? '127.0.0.1';
 const bindPort = opts.port ?? 0;
 const maxConcurrent = opts.maxConcurrent ?? DEFAULT_PROXY_CONCURRENCY;
 const upstreamTimeoutMs = opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
 if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 256) {
  throw badArg('maxConcurrent must be an integer between 1 and 256');
 }
 if (!Number.isSafeInteger(upstreamTimeoutMs) || upstreamTimeoutMs < 500 || upstreamTimeoutMs > 600_000) {
  throw badArg('upstreamTimeoutMs must be between 500 and 600000');
 }

 const activeTickets = new Map<string, ActiveTicket>();
 const allLiveTickets = new Set<ActiveTicket>();
 const activeControllers = new Set<AbortController>();
 let inFlight = 0;
 let closed = false;

 const cleanupTicket = (ticket: ActiveTicket) => {
  if (ticket.revoked) return;
  ticket.revoked = true;
  activeTickets.delete(ticket.id);
  clearTimeout(ticket.expiryTimer);
  for (const ac of ticket.controllers) {
   try { ac.abort(); } catch {}
  }
  ticket.controllers.clear();
  allLiveTickets.delete(ticket);
 };

 const claimTicket = (candidate: Buffer): {ticket: ActiveTicket} | {status: number; reason: string} => {
  const nowMs = Date.now();
  for (const ticket of activeTickets.values()) {
   if (ticket.expiresAt <= nowMs) {
    cleanupTicket(ticket);
    continue;
   }
   if (ticket.tokenBuf.length === candidate.length && timingSafeEqual(ticket.tokenBuf, candidate)) {
    if (ticket.authorized) {
     let ok = false;
     try { ok = Boolean(ticket.authorized()); } catch { ok = false; }
     if (!ok) {
      cleanupTicket(ticket);
      return {status: 403, reason: 'ticket authorization revoked'};
     }
    }
    if (ticket.uses >= ticket.maxUses) {
     activeTickets.delete(ticket.id);
     return {status: 403, reason: 'ticket usage limit exceeded'};
    }
    ticket.uses++;
    if (ticket.uses >= ticket.maxUses) {
     // Remove from lookup map immediately so concurrent callers cannot reuse a single-use ticket.
     activeTickets.delete(ticket.id);
    }
    return {ticket};
   }
  }
  return {status: 403, reason: 'invalid or expired proxy ticket'};
 };

 const server = http.createServer(async (req, res) => {
  const onEarlyError = () => {};
  req.on('error', onEarlyError);
  req.once('close', () => req.removeListener('error', onEarlyError));

  let bodyStream: Readable | null = null;
  const closeReject = (status: number, reason: string, extraHeaders?: Record<string, string>) => {
   if (bodyStream && bodyStream !== req) {
    bodyStream.destroy();
    bodyStream = null;
   }
   req.pause();
   if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, {'content-type': 'text/plain', connection: 'close', ...extraHeaders});
    res.end(reason + '\n', () => {
     if (!req.readableEnded && !req.destroyed) req.destroy();
    });
   } else if (!req.readableEnded && !req.destroyed) {
    req.destroy();
   }
  };

  if (closed) {
   closeReject(503, 'proxy shutting down');
   return;
  }

  const candidate = extractProxyTicket(req);
  if (!candidate) {
   closeReject(401, 'proxy ticket required');
   return;
  }

  const claimed = claimTicket(candidate);
  if ('status' in claimed) {
   closeReject(claimed.status, claimed.reason);
   return;
  }
  const {ticket} = claimed;

  const method = String(req.method || 'GET').toUpperCase();
  if (!ticket.allowedMethods.has(method)) {
   closeReject(403, 'method not permitted for this ticket');
   return;
  }

  let targetUrl = parseSafeTargetUrl(req, ticket.defaultOrigin);
  if (!targetUrl || !ticket.allowedOrigins.has(targetUrl.origin)) {
   closeReject(403, 'target origin outside allowed scope');
   return;
  }
  if (!pathAllowed(targetUrl.pathname, ticket.allowedPaths)) {
   closeReject(403, 'target path outside allowed scope');
   return;
  }

  if (inFlight >= maxConcurrent) {
   closeReject(503, 'too many concurrent proxy requests', {'retry-after': '1'});
   return;
  }

  inFlight++;
  const ac = new AbortController();
  activeControllers.add(ac);
  ticket.controllers.add(ac);

  const cancelRes = () => { if (!res.destroyed) res.destroy(); };
  ac.signal.addEventListener('abort', cancelRes, {once: true});
  const abortOnDisconnect = () => {
   if (!res.writableEnded) ac.abort();
  };
  const onReqErr = () => ac.abort();
  req.on('error', onReqErr);
  req.once('aborted', abortOnDisconnect);
  res.once('close', abortOnDisconnect);

  let extraHeaders: Record<string, string> | undefined;
  const hasBody = BODY_METHODS.has(method)
   || req.headers['content-length'] !== undefined
   || req.headers['transfer-encoding'] !== undefined;
  bodyStream = hasBody ? req : null;

  try {
   if (ticket.onInspect) {
    const inspected = await ticket.onInspect({
     method,
     path: targetUrl.pathname + targetUrl.search,
     targetUrl,
     headers: req.headers,
     req,
     signal: ac.signal,
    });
    if (ac.signal.aborted) return;
    if (inspected && 'allow' in inspected) {
     if (!inspected.allow) {
      closeReject(inspected.statusCode ?? 403, inspected.reason || 'request rejected by proxy policy');
      return;
     }
     if (inspected.targetUrl) {
      if (!ticket.allowedOrigins.has(inspected.targetUrl.origin) || !pathAllowed(inspected.targetUrl.pathname, ticket.allowedPaths)) {
       closeReject(403, 'rewritten target outside allowed scope');
       return;
      }
      targetUrl = inspected.targetUrl;
     }
     if (inspected.extraHeaders) extraHeaders = inspected.extraHeaders;
     if (inspected.bodyStream) bodyStream = inspected.bodyStream;
    }
   }

   const buildUpstreamHeaders = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
     const lower = k.toLowerCase();
     if (
      lower === 'authorization'
      || lower === 'proxy-authorization'
      || lower === 'x-proxy-ticket'
      || lower === 'x-proxy-target'
      || lower === 'host'
      || HOP_BY_HOP_HEADERS.has(lower)
     ) continue;
     if (!ticket.forwardHeaders.has(lower)) continue;
     if (typeof v === 'string' && v) out[lower] = v;
     else if (Array.isArray(v) && v.length) out[lower] = v.join(', ');
    }
    for (const [k, v] of Object.entries(ticket.injectHeaders)) {
     out[k.toLowerCase()] = v;
    }
    if (extraHeaders) {
     for (const [k, v] of Object.entries(extraHeaders)) {
      out[k.toLowerCase()] = v;
     }
    }
    return out;
   };

   let currentTarget = targetUrl;
   let upReq: http.ClientRequest | null = null;
   let upRes: http.IncomingMessage | null = null;
   for (let hop = 0; hop <= ticket.maxRedirects; hop++) {
    if (ticket.revoked || ac.signal.aborted) return;
    const opened = await openStreamingUpstream(
     currentTarget,
     method,
     buildUpstreamHeaders(),
     hop === 0 ? bodyStream : null,
     upstreamTimeoutMs,
     ac.signal,
    );
    upReq = opened.upReq;
    upRes = opened.upRes;
    const status = upRes.statusCode || 502;
    if (!REDIRECT_STATUSES.has(status) || ticket.maxRedirects === 0) break;
    const loc = typeof upRes.headers.location === 'string' ? upRes.headers.location : null;
    discardUpstreamResponse(upRes);
    upReq.destroy();
    upReq = null;
    upRes = null;
    if ((method !== 'GET' && method !== 'HEAD') || !loc || hop === ticket.maxRedirects) {
     closeReject(502, 'upstream redirect denied by proxy policy');
     return;
    }
    let nextUrl: URL;
    try { nextUrl = new URL(loc, currentTarget); } catch {
     closeReject(502, 'invalid upstream redirect');
     return;
    }
    if (
     (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:')
     || nextUrl.username || nextUrl.password
     || !ticket.allowedOrigins.has(nextUrl.origin)
     || !pathAllowed(nextUrl.pathname, ticket.allowedPaths)
    ) {
     closeReject(403, 'upstream redirect outside allowed scope');
     return;
    }
    currentTarget = nextUrl;
   }

   if (!upRes || ac.signal.aborted) return;

   const outHeaders: Record<string, string | string[]> = {};
   for (const [k, v] of Object.entries(upRes.headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || v === undefined) continue;
    outHeaders[lower] = v;
   }
   res.writeHead(upRes.statusCode || 502, outHeaders);
   await pipeline(upRes, res);
  } catch (err: any) {
   if (!ac.signal.aborted && err?.code !== 'ABORT_ERR' && err?.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
    opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    closeReject(502, 'upstream proxy error');
   }
  } finally {
   inFlight = Math.max(0, inFlight - 1);
   activeControllers.delete(ac);
   ticket.controllers.delete(ac);
   ac.signal.removeEventListener('abort', cancelRes);
   req.removeListener('error', onReqErr);
   req.removeListener('aborted', abortOnDisconnect);
   res.removeListener('close', abortOnDisconnect);
   if (ticket.uses >= ticket.maxUses && ticket.controllers.size === 0) {
    cleanupTicket(ticket);
   }
  }
 });

 server.on('error', err => {
  opts.onError?.(err instanceof Error ? err : new Error(String(err)));
 });

 await new Promise<void>((resolve, reject) => {
  const onErr = (err: Error) => {
   server.removeListener('listening', onListen);
   reject(err);
  };
  const onListen = () => {
   server.removeListener('error', onErr);
   resolve();
  };
  server.once('error', onErr);
  server.once('listening', onListen);
  server.listen(bindPort, bindHost);
 });

 const addr = server.address() as AddressInfo;
 const host = addr.address;
 const port = addr.port;
 const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

 return {
  host,
  port,
  url,
  issueTicket(spec: ScopedProxyTicketSpec): ScopedProxyTicketHandle {
   if (closed) throw new Error('Scoped HTTP proxy is closed');
   const ttlMs = clampFiniteInt(spec.ttlMs, 60_000, MIN_TICKET_TTL_MS, MAX_TICKET_TTL_MS, 'ttlMs');
   const maxUses = spec.maxUses === undefined
    ? 1
    : spec.maxUses === Number.POSITIVE_INFINITY
     ? Number.POSITIVE_INFINITY
     : clampFiniteInt(spec.maxUses, 1, 1, 1_000_000, 'maxUses');
   const {defaultOrigin, set: allowedOrigins} = normalizeAllowedOrigins(spec.allowedOrigins);
   const allowedMethods = new Set(
    (spec.allowedMethods?.length ? spec.allowedMethods : ['GET', 'HEAD']).map(m => String(m).trim().toUpperCase()).filter(Boolean),
   );
   if (allowedMethods.size === 0) throw badArg('allowedMethods must not be empty');
   const forwardHeaders = spec.forwardHeaders
    ? new Set(spec.forwardHeaders.map(h => String(h).trim().toLowerCase()).filter(Boolean))
    : new Set(DEFAULT_FORWARD_HEADERS);
   const injectHeaders: Record<string, string> = {};
   if (spec.injectHeaders) {
    for (const [k, v] of Object.entries(spec.injectHeaders)) {
     const name = String(k).trim();
     if (!name || /[\r\n:]/.test(name)) throw badArg(`Invalid injected header name: ${k}`);
     const val = String(v);
     if (/[\r\n]/.test(val)) throw badArg(`Invalid injected header value for ${k}`);
     injectHeaders[name] = val;
    }
   }
   const maxRedirects = spec.maxRedirects === undefined
    ? 0
    : Math.min(5, Math.max(0, Math.trunc(Number(spec.maxRedirects) || 0)));

   const id = randomBytes(8).toString('hex');
   const token = randomBytes(24).toString('base64url');
   const expiresAt = Date.now() + ttlMs;
   const ticket: ActiveTicket = {
    id,
    token,
    tokenBuf: Buffer.from(token, 'utf8'),
    defaultOrigin,
    allowedOrigins,
    allowedPaths: spec.allowedPaths ? [...spec.allowedPaths] : null,
    allowedMethods,
    injectHeaders,
    forwardHeaders,
    authorized: spec.authorized,
    onInspect: spec.onInspect,
    maxRedirects,
    maxUses,
    uses: 0,
    expiresAt,
    expiryTimer: setTimeout(() => cleanupTicket(ticket), ttlMs),
    controllers: new Set(),
    revoked: false,
   };
   ticket.expiryTimer.unref();
   activeTickets.set(id, ticket);
   allLiveTickets.add(ticket);

   return {
    token,
    proxyUrl: url,
    expiresAt,
    revoke: () => cleanupTicket(ticket),
   };
  },
  activeTicketCount() {
   const nowMs = Date.now();
   for (const ticket of activeTickets.values()) {
    if (ticket.expiresAt <= nowMs) cleanupTicket(ticket);
   }
   return activeTickets.size;
  },
  inFlightCount() {
   return inFlight;
  },
  sanitize(text: string): string {
   let out = String(text ?? '');
   for (const ticket of allLiveTickets) {
    if (ticket.token) out = out.split(ticket.token).join('[redacted]');
    for (const val of Object.values(ticket.injectHeaders)) {
     if (val.length >= 8) out = out.split(val).join('[redacted]');
    }
   }
   return redact(out);
  },
  async close(): Promise<void> {
   if (closed) return;
   closed = true;
   for (const ticket of [...allLiveTickets]) cleanupTicket(ticket);
   for (const ac of [...activeControllers]) {
    try { ac.abort(); } catch {}
   }
   activeControllers.clear();
   await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
   });
  },
 };
}

// ---------------------------------------------------------------------------
// 3. Namespaced transactional KV store for extensions
// ---------------------------------------------------------------------------

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const AUDIT_ACTION_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

export interface ExtensionStoreEntry<T = unknown> {
 key: string;
 value: T;
 updated: string;
}

export interface ExtensionStore {
 readonly pluginId: string;
 get<T = unknown>(key: string): T | undefined;
 get<T>(key: string, fallback: T): T;
 set<T = unknown>(key: string, value: T): void;
 del(key: string): boolean;
 list<T = unknown>(prefix?: string): ExtensionStoreEntry<T>[];
 /** Runs an atomic read-modify-write inside a SQLite write transaction (never loses concurrent updates). */
 update<T = unknown>(key: string, fn: (current: T | undefined) => T): T;
}

function assertPluginId(pluginId: string): string {
 const id = String(pluginId || '').trim();
 if (!PLUGIN_ID_RE.test(id)) throw badArg(`Invalid pluginId: ${pluginId}`);
 return id;
}

function assertStoreKey(key: string): string {
 if (typeof key !== 'string' || !key || key.length > 256 || key.includes('\0')) {
  throw badArg('Store key must be a non-empty string up to 256 characters');
 }
 return key;
}

function ensureExtensionKvTable() {
 db.exec(`CREATE TABLE IF NOT EXISTS extension_kv (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
 )`);
}

function escapeLike(s: string): string {
 return s.replace(/[\\%_]/g, ch => '\\' + ch);
}

/**
 * Returns a strictly namespaced SQLite KV store for an extension (`extension_kv` table).
 * Store secrets with `credential`/`saveCredential`, not `createExtensionStore`.
 */
export function createExtensionStore(pluginId: string): ExtensionStore {
 const id = assertPluginId(pluginId);
 ensureExtensionKvTable();

 const readRaw = <T>(key: string): T | undefined => {
  const k = assertStoreKey(key);
  const row = db.prepare('SELECT value FROM extension_kv WHERE plugin_id=? AND key=?').get(id, k) as {value?: string} | undefined;
  if (!row || typeof row.value !== 'string') return undefined;
  return JSON.parse(row.value) as T;
 };

 const writeRaw = (key: string, value: unknown) => {
  const k = assertStoreKey(key);
  if (value === undefined) throw badArg('Cannot store undefined; use del(key) instead');
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw badArg('Value is not JSON-serializable');
  db.prepare(
   `INSERT INTO extension_kv(plugin_id, key, value, updated) VALUES(?,?,?,?)
    ON CONFLICT(plugin_id, key) DO UPDATE SET value=excluded.value, updated=excluded.updated`,
  ).run(id, k, encoded, now());
 };

 const deleteRaw = (key: string): boolean => {
  const k = assertStoreKey(key);
  const info = db.prepare('DELETE FROM extension_kv WHERE plugin_id=? AND key=?').run(id, k) as {changes?: number | bigint};
  return Number(info?.changes ?? 0) > 0;
 };

 function get<T = unknown>(key: string): T | undefined;
 function get<T>(key: string, fallback: T): T;
 function get<T>(key: string, fallback?: T): T | undefined {
  const val = readRaw<T>(key);
  return val === undefined ? fallback : val;
 }

 return {
  pluginId: id,
  get,
  set<T = unknown>(key: string, value: T): void {
   writeRaw(key, value);
  },
  del(key: string): boolean {
   return deleteRaw(key);
  },
  list<T = unknown>(prefix?: string): ExtensionStoreEntry<T>[] {
   const rows = prefix
    ? (db.prepare("SELECT key, value, updated FROM extension_kv WHERE plugin_id=? AND key LIKE ? ESCAPE '\\' ORDER BY key ASC")
     .all(id, escapeLike(prefix) + '%') as {key: string; value: string; updated: string}[])
    : (db.prepare('SELECT key, value, updated FROM extension_kv WHERE plugin_id=? ORDER BY key ASC')
     .all(id) as {key: string; value: string; updated: string}[]);
   return rows.map(row => ({
    key: row.key,
    value: JSON.parse(row.value) as T,
    updated: row.updated,
   }));
  },
  update<T = unknown>(key: string, fn: (current: T | undefined) => T): T {
   const k = assertStoreKey(key);
   let savepoint: string | null = null;
   try {
    db.exec('BEGIN IMMEDIATE');
   } catch (err: any) {
    if (!/within a transaction/i.test(String(err?.message || ''))) throw err;
    savepoint = 'ext_kv_' + randomBytes(4).toString('hex');
    db.exec(`SAVEPOINT ${savepoint}`);
   }
   try {
    const current = readRaw<T>(k);
    const next = fn(current);
    if (next === undefined) {
     deleteRaw(k);
    } else {
     writeRaw(k, next);
    }
    db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
    return next;
   } catch (err) {
    try {
     db.exec(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK');
    } catch {}
    throw err;
   }
  },
 };
}

// ---------------------------------------------------------------------------
// 4. Standardized redacted extension audit logging
// ---------------------------------------------------------------------------

const SENSITIVE_FIELD_RE = /(?:token|secret|password|passwd|api_?key|authorization|cookie|private_?key|credential)/i;

export interface ExtensionAuditOptions {
 actor?: string;
 spaceId?: string | null;
 taskId?: string | null;
 action: string;
 summary: string;
 detail?: Record<string, unknown>;
}

export interface ExtensionAuditRecord {
 kind: string;
 pluginId: string;
 action: string;
 actor: string | null;
 spaceId: string | null;
 taskId: string | null;
 summary: string;
 detail?: Record<string, unknown>;
 message: string;
 created: string;
}

function sanitizeAuditValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
 if (value === null || value === undefined) return value;
 if (typeof value === 'string') {
  const clean = redact(value).replace(/[\r\n]+/g, ' ');
  return clean.length > 400 ? clean.slice(0, 400) + '…' : clean;
 }
 if (typeof value === 'number' || typeof value === 'boolean') return value;
 if (typeof value !== 'object') return redact(String(value));
 if (seen.has(value)) return '[circular]';
 if (depth >= 4) return '[truncated]';
 seen.add(value);
 if (Array.isArray(value)) {
  return value.slice(0, 32).map(item => sanitizeAuditValue(item, depth + 1, seen));
 }
 const out: Record<string, unknown> = {};
 for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
  out[k] = SENSITIVE_FIELD_RE.test(k) ? '[redacted]' : sanitizeAuditValue(v, depth + 1, seen);
 }
 return out;
}

/** Records a redacted, space-scoped structured audit event for an extension. */
export function recordExtensionAudit(pluginId: string, opts: ExtensionAuditOptions): ExtensionAuditRecord {
 const id = assertPluginId(pluginId);
 if (!opts || typeof opts !== 'object') throw badArg('Audit options are required');
 const action = String(opts.action || '').trim();
 if (!AUDIT_ACTION_RE.test(action)) throw badArg(`Invalid audit action: ${opts.action}`);
 const rawSummary = String(opts.summary || '').trim();
 if (!rawSummary) throw badArg('Audit summary is required');

 const cleanActor = opts.actor ? redact(String(opts.actor).trim()).replace(/[\r\n]+/g, ' ').slice(0, 120) : null;
 const cleanSummary = redact(rawSummary).replace(/[\r\n]+/g, ' ').slice(0, 500);
 const taskId = opts.taskId ? String(opts.taskId).trim() : null;
 let spaceId = opts.spaceId !== undefined ? (opts.spaceId ? String(opts.spaceId).trim() : null) : null;
 if (!spaceId && taskId) {
  try {
   const row = db.prepare('SELECT space_id FROM tasks WHERE id=?').get(taskId) as {space_id?: string} | undefined;
   if (row?.space_id) spaceId = row.space_id;
  } catch { /* ignore if tasks table not queried */ }
 }

 let cleanDetail: Record<string, unknown> | undefined;
 if (opts.detail && typeof opts.detail === 'object' && !Array.isArray(opts.detail)) {
  cleanDetail = sanitizeAuditValue(opts.detail, 0, new WeakSet()) as Record<string, unknown>;
 }

 const kind = `audit:${id}`;
 const detailSuffix = cleanDetail && Object.keys(cleanDetail).length > 0 ? ' ' + JSON.stringify(cleanDetail) : '';
 const rawMessage = `[${id}] ${action}${cleanActor ? ` (${cleanActor})` : ''}: ${cleanSummary}${detailSuffix}`;
 const message = redact(rawMessage).slice(0, 2000);
 const created = now();

 event(kind, message, spaceId, taskId, {announced: true});

 return {
  kind,
  pluginId: id,
  action,
  actor: cleanActor,
  spaceId,
  taskId,
  summary: cleanSummary,
  ...(cleanDetail ? {detail: cleanDetail} : {}),
  message,
  created,
 };
}
