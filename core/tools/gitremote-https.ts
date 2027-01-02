// Explicit opt-in, streaming, repo-scoped HTTP->HTTPS reverse proxy for read-only GitHub git_remote helper jobs.
// Security & resource boundaries:
// - Disabled by default (SSH-only installations never open this listener).
// - Real GitHub tokens stay on the host and never enter helper containers (not in argv, env, stdin, tmpfs, metadata, or .git/config).
// - Each helper job is issued a short-lived, single-repo ticket only after acquiring the repository lock, delivered via stdin into
//   0600 tmpfs and read through git's credential.helper pipe. Releasing or expiring a ticket immediately aborts all in-flight upstream work.
// - Pack requests and responses stream end-to-end with backpressure (no whole-body buffering), bounded concurrency, client-disconnect
//   cancellation, and explicit cleanup of discarded responses prior to redirects or authenticated retries.
// - Public reads stay anonymous unless the upstream requires auth and the caller is permitted to read private repos.
// - Redirects are handled manually and refused if they leave the authorized upstream origin or repository.
import http from 'node:http';
import https from 'node:https';
import {pipeline} from 'node:stream/promises';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import {profile} from '../profile.mjs';

export const DEFAULT_GITHUB_HTTPS_PORT = 2224;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;
const MAX_REDIRECTS = 2;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/i;

/** HTTPS git fallback is strictly opt-in so SSH-only deployments never open an extra listener. */
export function isGitHttpsEnabled(
 env: NodeJS.ProcessEnv = process.env,
 prof: any = profile,
): boolean {
 const raw = String(env.HERALD_GIT_HTTPS || '').trim().toLowerCase();
 if (raw === '1' || raw === 'true') return true;
 if (raw === '0' || raw === 'false') return false;
 return prof?.github?.https === true;
}

export function gitHttpsPort(env: NodeJS.ProcessEnv = process.env): number {
 const raw = env.HERALD_GIT_HTTPS_PORT;
 if (!raw) return DEFAULT_GITHUB_HTTPS_PORT;
 const n = Number(raw);
 if (!Number.isInteger(n) || n < 1 || n > 65535) {
  throw new Error(`Invalid HERALD_GIT_HTTPS_PORT: ${raw}`);
 }
 return n;
}

export type ParsedGitSmartRoute = {
 repo: string; // normalized lowercase "owner/repo"
 kind: 'info-refs' | 'upload-pack';
 upstreamPath: string; // canonical "/<owner>/<repo>.git/..."
};

/** Validates and parses a read-only Git Smart HTTP request path + query. Rejects writes and malformed paths. */
export function parseGitSmartPath(method: string, rawUrl: string): ParsedGitSmartRoute | null {
 const m = String(method || '').toUpperCase();
 if (m !== 'GET' && m !== 'POST') return null;
 if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || /[\s#]/.test(rawUrl) || rawUrl.length > 512) return null;
 if (rawUrl.includes('\0') || rawUrl.includes('\\') || rawUrl.includes('..') || ENCODED_TRAVERSAL.test(rawUrl)) return null;
 let parsed: URL;
 try { parsed = new URL(rawUrl, 'http://herald.local'); } catch { return null; }
 let pathname: string;
 try { pathname = decodeURIComponent(parsed.pathname); } catch { return null; }
 if (pathname.includes('\0') || pathname.includes('\\') || pathname.includes('..') || pathname.includes('//')) return null;

 // GET /<owner>/<repo>(.git)?/info/refs?service=git-upload-pack
 const info = pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/info\/refs$/);
 if (info) {
  if (m !== 'GET') return null;
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'service') return null;
  const service = parsed.searchParams.get('service');
  if (service !== 'git-upload-pack') return null;
  return {
   repo: `${info[1]}/${info[2]}`.toLowerCase(),
   kind: 'info-refs',
   upstreamPath: `/${info[1]}/${info[2]}.git/info/refs?service=git-upload-pack`,
  };
 }

 // POST /<owner>/<repo>(.git)?/git-upload-pack
 const rpc = pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/git-upload-pack$/);
 if (rpc) {
  if (m !== 'POST' || parsed.search) return null;
  return {
   repo: `${rpc[1]}/${rpc[2]}`.toLowerCase(),
   kind: 'upload-pack',
   upstreamPath: `/${rpc[1]}/${rpc[2]}.git/git-upload-pack`,
  };
 }
 return null;
}

export type HttpsJobSpec = {
 repo: string; // "owner/repo"
 canUseAuth: boolean;
 githubToken: string | null;
 ttlMs: number;
 authorized?: () => boolean;
};

type ActiveJob = {
 tokenBuf: Buffer;
 repo: string;
 canUseAuth: boolean;
 githubToken: string | null;
 authenticated: boolean;
 expiresAt: number;
 expiryTimer: NodeJS.Timeout;
 monitor?: NodeJS.Timeout;
 current: () => boolean;
 controllers: Set<AbortController>;
};

export type GitHttpsProxyHandle = {
 readonly host: string;
 readonly port: number;
 registerJob(spec: HttpsJobSpec): {jobToken: string; release: () => void};
 activeJobCount(): number;
 inFlightCount(): number;
 close(): Promise<void>;
};

export type GitHttpsProxyOptions = {
 host: string;
 port: number;
 upstreamBase?: string; // defaults to 'https://github.com' (injectable for local fixture tests)
 maxConcurrent?: number;
 onError?: (err: Error) => void;
};

function extractJobToken(authHeader: string | undefined): Buffer | null {
 if (!authHeader) return null;
 const match = String(authHeader).match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
 if (!match) return null;
 let decoded: string;
 try { decoded = Buffer.from(match[1], 'base64').toString('utf8'); } catch { return null; }
 const idx = decoded.indexOf(':');
 if (idx < 0) return null;
 const user = decoded.slice(0, idx);
 const pass = decoded.slice(idx + 1);
 if (user !== 'x-herald-job' || !pass) return null;
 return Buffer.from(pass, 'utf8');
}

function buildGithubAuthHeader(token: string): string {
 return 'Basic ' + Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
}

function sanitizeUpstreamHeaders(
 req: http.IncomingMessage,
 method: string,
 authHeader: string | null,
): Record<string, string> {
 const out: Record<string, string> = {
  'user-agent': String(req.headers['user-agent'] || 'git/herald'),
  'accept-encoding': 'identity',
 };
 const allowed: ('accept' | 'git-protocol' | 'content-type' | 'content-encoding' | 'content-length')[] = ['accept', 'git-protocol'];
 if (method === 'POST') allowed.push('content-type', 'content-encoding', 'content-length');
 for (const name of allowed) {
  const v = req.headers[name];
  if (typeof v === 'string' && v) out[name] = v;
 }
 if (authHeader) out.authorization = authHeader;
 return out;
}

/** Ensures a discarded upstream response is drained/closed so sockets are never leaked. */
function discardResponse(res: http.IncomingMessage) {
 res.resume();
 res.destroy();
}

/**
 * Resolves a redirect Location against the current upstream URL and enforces that
 * the effective destination stays on the exact upstream origin and authorized repository.
 */
function resolveAuthorizedRedirect(
 currentUrl: URL,
 location: string,
 upstreamOrigin: string,
 authorizedRepo: string,
 method: string,
): URL | null {
 let next: URL;
 try { next = new URL(location, currentUrl); } catch { return null; }
 if (next.origin !== upstreamOrigin) return null;
 if (next.username || next.password) return null;
 const parsed = parseGitSmartPath(method, next.pathname + next.search);
 if (!parsed) return null;
 if (parsed.repo !== authorizedRepo) return null;
 return next;
}

/**
 * Issues a single streaming HTTP/HTTPS request to upstream.
 * For POST, pipes `clientReq` directly to `upReq` with backpressure (no whole-body buffering).
 * Cancels both `upReq` and `upRes` immediately if `signal` aborts.
 */
function openUpstreamStream(
 target: URL,
 method: string,
 headers: Record<string, string>,
 clientReq: http.IncomingMessage | null,
 signal: AbortSignal,
): Promise<{upReq: http.ClientRequest; upRes: http.IncomingMessage}> {
 return new Promise((resolve, reject) => {
  if (signal.aborted) {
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
  const upReq = mod.request(target, {method, headers, timeout: 120_000}, upRes => {
   if (settled) {
    discardResponse(upRes);
    return;
   }
   settled = true;
   if (signal.aborted) {
    discardResponse(upRes);
    reject(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
    return;
   }
   const onAbortAfterResp = () => {
    upRes.destroy();
    upReq.destroy();
   };
   signal.addEventListener('abort', onAbortAfterResp, {once: true});
   upRes.once('close', () => {
    signal.removeEventListener('abort', onAbortAfterResp);
    signal.removeEventListener('abort', onAbort);
   });
   resolve({upReq, upRes});
  });

  const onAbort = () => {
   upReq.destroy(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
   finishErr(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
  };
  signal.addEventListener('abort', onAbort, {once: true});

  upReq.on('timeout', () => {
   upReq.destroy(new Error('Upstream request timed out'));
  });
  upReq.on('error', finishErr);

  if (clientReq && method === 'POST') {
   void pipeline(clientReq, upReq).catch(err => {
    // Request stream abort/close cancels the upstream request without unhandled rejection.
    upReq.destroy();
    finishErr(err);
   });
  } else {
   upReq.end();
  }
 });
}

async function openUpstreamBound(
 initialUrl: URL,
 upstreamOrigin: string,
 authorizedRepo: string,
 method: string,
 req: http.IncomingMessage,
 authHeader: string | null,
 signal: AbortSignal,
 current: () => boolean,
): Promise<{upReq: http.ClientRequest; upRes: http.IncomingMessage} | {denied: string}> {
 let target = initialUrl;
 for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
  if (!current()) return {denied: 'Git authorization expired'};
  const {upReq, upRes} = await openUpstreamStream(
   target,
   method,
   sanitizeUpstreamHeaders(req, method, authHeader),
   method === 'POST' ? req : null,
   signal,
  );
  const status = upRes.statusCode || 502;
  if (!REDIRECT_STATUSES.has(status)) return {upReq, upRes};

  const loc = typeof upRes.headers.location === 'string' ? upRes.headers.location : null;
  discardResponse(upRes);
  upReq.destroy();
  // POST streams cannot be replayed after redirecting; only GET info/refs may follow canonical same-repo redirects.
  if (method !== 'GET' || !loc || hop === MAX_REDIRECTS) {
   return {denied: 'Upstream redirect outside authorized repository scope'};
  }
  const next = resolveAuthorizedRedirect(target, loc, upstreamOrigin, authorizedRepo, method);
  if (!next) {
   return {denied: 'Upstream redirect outside authorized repository scope'};
  }
  target = next;
 }
 return {denied: 'Too many redirects'};
}

/** Starts the streaming repo-scoped Git HTTPS reverse proxy. Rejects on bind/listen failure. */
export async function startGitHttpsProxy(opts: GitHttpsProxyOptions): Promise<GitHttpsProxyHandle> {
 const upstreamUrl = new URL(opts.upstreamBase || 'https://github.com');
 const upstreamOrigin = upstreamUrl.origin;
 const maxConcurrent = opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
 if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw Error('Invalid Git concurrency limit');
 const jobs = new Map<string, ActiveJob>();
 let inFlight = 0;

 const revokeJob = (jobToken: string) => {
  const job = jobs.get(jobToken);
  if (!job) return;
  jobs.delete(jobToken);
  clearTimeout(job.expiryTimer);
  clearInterval(job.monitor);
  for (const ac of job.controllers) {
   try { ac.abort(); } catch {}
  }
  job.controllers.clear();
 };

 const lookupJob = (candidate: Buffer): ActiveJob | null => {
  const nowMs = Date.now();
  for (const [id, job] of jobs) {
   if (job.expiresAt <= nowMs) {
    revokeJob(id);
    continue;
   }
   if (job.tokenBuf.length === candidate.length && timingSafeEqual(job.tokenBuf, candidate)) {
    return job.current() ? job : null;
   }
  }
  return null;
 };

 const server = http.createServer(async (req, res) => {
  const onEarlyReqError = () => {};
  req.on('error', onEarlyReqError);
  req.once('close', () => req.removeListener('error', onEarlyReqError));

  const closeReject = (status: number, reason: string, extraHeaders?: Record<string, string>) => {
   req.pause();
   if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, {'content-type': 'text/plain', 'connection': 'close', ...extraHeaders});
    res.end(reason + '\n', () => {
     if (!req.readableEnded && !req.destroyed) req.destroy();
    });
   } else if (!req.readableEnded && !req.destroyed) {
    req.destroy();
   }
  };

  const rawAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  if (!rawAuth) {
   res.writeHead(401, {'www-authenticate': 'Basic realm="herald-git"', 'content-type': 'text/plain'});
   res.end('helper job credentials required\n');
   return;
  }
  const cand = extractJobToken(rawAuth);
  const job = cand ? lookupJob(cand) : null;
  if (!job) {
   closeReject(403, 'invalid or expired helper job credential');
   return;
  }

  const method = String(req.method || 'GET').toUpperCase();
  const parsed = parseGitSmartPath(method, String(req.url || ''));
  if (!parsed) {
   closeReject(403, 'unsupported git endpoint');
   return;
  }
  if (parsed.repo !== job.repo) {
   closeReject(403, 'repository outside authorized job scope');
   return;
  }

  if (inFlight >= maxConcurrent) {
   closeReject(503, 'too many concurrent git proxy requests', {'retry-after': '1'});
   return;
  }

  inFlight++;
  const ac = new AbortController();
  job.controllers.add(ac);

  // Revocation must close the downstream socket even before upstream headers exist.
  const cancelResponse = () => { if (!res.destroyed) res.destroy(); };
  ac.signal.addEventListener('abort', cancelResponse, {once: true});
  const abortOnDisconnect = () => {
   if (!res.writableEnded) ac.abort();
  };
  const onReqError = () => ac.abort();
  req.on('error', onReqError);
  req.once('aborted', abortOnDisconnect);
  res.once('close', abortOnDisconnect);

  let activeUpReq: http.ClientRequest | null = null;
  let activeUpRes: http.IncomingMessage | null = null;

  try {
   const target = new URL(parsed.upstreamPath, upstreamOrigin);
   const shouldAuthFirst = job.authenticated;
   if (shouldAuthFirst && (!job.canUseAuth || !job.githubToken)) {
    closeReject(403, 'authenticated operation requires authorized GitHub credentials');
    return;
   }

   let opened = await openUpstreamBound(
    target,
    upstreamOrigin,
    job.repo,
    method,
    req,
    shouldAuthFirst ? buildGithubAuthHeader(job.githubToken!) : null,
    ac.signal, job.current,
   );

   if ('denied' in opened) {
    if (!ac.signal.aborted) {
     closeReject(403, opened.denied);
    }
    return;
   }

   activeUpReq = opened.upReq;
   activeUpRes = opened.upRes;

   // Public reads stay anonymous: only retry GET info/refs with host token if upstream returns 401/404 and job is authorized.
   const firstStatus = activeUpRes.statusCode || 502;
   if (!shouldAuthFirst && method === 'GET' && (firstStatus === 401 || firstStatus === 404) && job.canUseAuth && job.githubToken) {
    discardResponse(activeUpRes);
    activeUpReq.destroy();
    activeUpReq = null;
    activeUpRes = null;

    job.authenticated = true;
    opened = await openUpstreamBound(
     target,
     upstreamOrigin,
     job.repo,
     method,
     req,
     buildGithubAuthHeader(job.githubToken),
     ac.signal, job.current,
    );
    if ('denied' in opened) {
     if (!ac.signal.aborted) {
      closeReject(403, opened.denied);
     }
     return;
    }
    activeUpReq = opened.upReq;
    activeUpRes = opened.upRes;
   }

   if (ac.signal.aborted) {
    discardResponse(activeUpRes);
    activeUpReq.destroy();
    return;
   }

   const respHeaders: Record<string, string> = {};
   for (const name of ['content-type', 'cache-control', 'pragma', 'expires'] as const) {
    const v = activeUpRes.headers[name];
    if (typeof v === 'string' && v) respHeaders[name] = v;
   }
   res.writeHead(activeUpRes.statusCode || 502, respHeaders);
   await pipeline(activeUpRes, res);
  } catch (err: any) {
   if (activeUpRes) discardResponse(activeUpRes);
   if (activeUpReq) activeUpReq.destroy();
   if (!ac.signal.aborted && !res.destroyed) {
    if (!res.headersSent) {
     closeReject(502, 'upstream git proxy error');
    } else {
     res.destroy();
    }
   }
  } finally {
   req.removeListener('error', onReqError);
   req.removeListener('aborted', abortOnDisconnect);
   res.removeListener('close', abortOnDisconnect);
   ac.signal.removeEventListener('abort', cancelResponse);
   job.controllers.delete(ac);
   inFlight--;
  }
 });

 // Disable Node's default 5-minute total requestTimeout so large streamed packs can run up to the job's own TTL,
 // while keeping a strict headersTimeout and per-upstream socket idle timeout.
 server.requestTimeout = 0;
 server.headersTimeout = 30_000;

 await new Promise<void>((resolve, reject) => {
  const onStartupError = (err: Error) => {
   server.removeListener('listening', onListening);
   opts.onError?.(err);
   reject(err);
  };
  const onListening = () => {
   server.removeListener('error', onStartupError);
   server.on('error', (err: Error) => opts.onError?.(err));
   resolve();
  };
  server.once('error', onStartupError);
  server.once('listening', onListening);
  server.listen(opts.port, opts.host);
 });

 const addr = server.address() as AddressInfo;
 return {
  host: opts.host,
  port: addr.port,
  registerJob(spec: HttpsJobSpec) {
   const jobToken = randomBytes(32).toString('hex');
   const ttl = Math.max(50, spec.ttlMs);
   const expiryTimer = setTimeout(() => revokeJob(jobToken), ttl);
   expiryTimer.unref();
   const current=()=>{
    const job=jobs.get(jobToken);
    if (!job) return false;
    try {
     if (job.expiresAt>Date.now() && (!spec.authorized || spec.authorized())) return true;
    } catch { /* Fail closed if access can no longer be established. */ }
    revokeJob(jobToken);
    return false;
   };
   // A streaming exchange may outlive the worker's membership or task attempt.
   const monitor=spec.authorized ? setInterval(()=>{
    if (jobs.get(jobToken)?.controllers.size) current();
   },1000).unref() : undefined;
   jobs.set(jobToken, {
    current,monitor,
    tokenBuf: Buffer.from(jobToken, 'utf8'),
    repo: spec.repo.toLowerCase(),
    canUseAuth: spec.canUseAuth,
    githubToken: spec.githubToken,
    authenticated: false,
    expiresAt: Date.now() + ttl,
    expiryTimer,
    controllers: new Set(),
   });
   return {
    jobToken,
    release: () => revokeJob(jobToken),
   };
  },
  activeJobCount: () => jobs.size,
  inFlightCount: () => inFlight,
  close: () => new Promise<void>((resolve, reject) => {
   for (const id of [...jobs.keys()]) revokeJob(id);
   server.close(err => err ? reject(err) : resolve());
   server.closeAllConnections();
  }),
 };
}

/**
 * Builds forced GIT_CONFIG_* entries for an HTTPS helper job.
 * - Uses git's credential.helper shell pipe reading `credFile` (written via stdin into 0600 tmpfs).
 * - Never puts any secret into git argv, container env, or persistent .git/config.
 * - Disables hooks, fsmonitor, redirects, and all protocols other than the internal proxy HTTP link.
 */
export function buildHttpsGitConfig(credFile: string): [string, string][] {
 if (!/^\/[\w./-]+$/.test(credFile)) throw new Error('Invalid credential file path');
 const helper = `!f() { [ "$1" = get ] && { printf 'username=x-herald-job\\npassword='; cat '${credFile}'; printf '\\n'; }; }; f`;
 return [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', ''],
  ['protocol.allow', 'never'],
  ['protocol.http.allow', 'always'],
  ['http.followRedirects', 'false'],
  ['safe.directory', '*'],
  ['credential.helper', ''],
  ['credential.helper', helper],
  ['credential.useHttpPath', 'true'],
 ];
}

/** Redacts any accidental occurrence of tokens and normalizes internal proxy URLs back to https://github.com/. */
export function sanitizeHttpsGitOutput(
 output: string,
 proxyOrigin: string,
 secrets: (string | null | undefined)[],
): string {
 let out = output;
 for (const s of secrets) {
  if (s) out = out.split(s).join('[redacted]');
 }
 if (proxyOrigin) {
  const escaped = proxyOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  out = out.replace(new RegExp(escaped + '/', 'g'), 'https://github.com/');
 }
 return out;
}
