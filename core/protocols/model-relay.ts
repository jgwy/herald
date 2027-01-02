import {t as tr} from '../i18n/context.ts';
// Universal Model Relay Engine ("everything is a relay"):
// - Multi-protocol adapters: OpenAI (/v1/responses, /v1/chat/completions), Anthropic (/v1/messages), Gemini streaming
// - Key Ring & 24h cooldown failover (primary apiKey + fallbackKeys)
// - Concurrency semaphore queue, exponential 429 backoff, and persistent concurrency outage fail-fast
// - Atomic BEGIN IMMEDIATE budget reservation & multi-currency SSE usage settlement
// - SSRF-safe URL validation & pluggable adjustRequest hook
import {createHash, randomUUID} from 'node:crypto';
import {Readable, Transform} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance} from 'fastify';

export type RelayProtocol = 'responses' | 'chat_completions' | 'messages' | 'gemini';

export interface RelayUsage {
 input_tokens?: number;
 output_tokens?: number;
 /** Cumulative reasoning tokens included in output_tokens. */
 reasoning_tokens?: number;
 cached_tokens?: number;
 cache_write_tokens?: number;
}

/** One terminal result for a reserved request. Unknown counts are never treated as cache misses. */
type Settlement = {
 status: 'settled'; inputTokens: number; outputTokens: number;
 cacheReadTokens: number; cacheWriteTokens: number; cost: number;
} | {status: 'usage_unknown' | 'outcome_unknown' | 'rejected'};
export type ExecutionUsage = Readonly<Settlement & {
 id: string; taskId: string; spaceId: string; harness: string; role: string | null; sessionTag: string | null;
 profileId: string | null; providerId: string | null; model: string | null; protocol: RelayProtocol;
 ts: string; elapsedMs: number; currency: string;
}>;

export interface RelayConfig {
 endpoint: string;
 apiKey: string;
 fallbackKeys?: string | string[];
 model?: string;
 auth?: string;
 provider?: string;
 inputPrice?: number;
 outputPrice?: number;
 cachePrice?: number;
 cacheWritePrice?: number;
 currency?: string;
}

export interface BudgetLimit {
 monthly?: number | null;
 spaceMonthly?: number | null;
 /** Optional currency override when checking the global monthly cap (defaults to the connection currency). */
 monthlyCurrency?: string;
 estimate?: number;
}

export interface RelayReject {
 status: number;
 body: any;
 headers?: Record<string, string>;
}

export interface RelayCost {
 cost: number;
 totalInput: number;
 output: number;
 cached: number;
 written: number;
}

export interface ModelRelayOptions {
 id: string;
 provider?: string;
 label?: string;
 db: any;
 getConfig: (spaceId: string) => RelayConfig | null | undefined;
 monthKey: () => string;
 now: () => string;
 clearHarnessDown: (id: string) => void;
 keyRefused: (id: string, status: number, text: string, spaceId: string, taskId: string) => void;
 event?: (kind: string, message: string, spaceId: string, taskId: string) => void;
 getSetting?: (key: string, fallback?: any) => any;
 setSetting?: (key: string, value: any) => void;
 getBudgets?: (spaceId: string, body: any, config: RelayConfig, protocol: RelayProtocol) => BudgetLimit | null | undefined;
 /** Optional pre-flight validation/mutation hook run after auth/config/SSRF checks and before model overwrite or budget reservation. */
 beforeRequest?: (ctx: {
  req: any;
  body: any;
  config: RelayConfig;
  worker: any;
  protocol: RelayProtocol;
  subPath: string;
 }) => RelayReject | void | Promise<RelayReject | void>;
 adjustRequest?: (body: any, config: RelayConfig, worker: any, protocol: RelayProtocol) => void;
 /** Optional custom cost calculator (e.g. tiered long-context pricing). */
 computeCost?: (config: RelayConfig, protocol: RelayProtocol, usage: RelayUsage) => RelayCost;
 /** Optional SSE event-block transformer factory (receives each `\n\n`-delimited SSE block and returns the rewritten block). */
 createSseEventTransformer?: (ctx: {
  protocol: RelayProtocol;
  config: RelayConfig;
  worker: any;
 }) => (eventBlock: string) => string;
 /** Optional hook to rewrite the request body and retry once on a non-OK upstream response. */
 retryBodyOnError?: (ctx: {
  status: number;
  errorText: string;
  body: any;
  config: RelayConfig;
  worker: any;
  protocol: RelayProtocol;
 }) => any | null | undefined;
 /** Optional observer invoked when the final upstream attempt fails (receives key-redacted error text). */
 onUpstreamError?: (ctx: {
  status: number;
  errorText: string;
  safeErrorText: string;
  body: any;
  requestBytes: number;
  config: RelayConfig;
  worker: any;
  protocol: RelayProtocol;
 }) => void;
 /** When true, mark even the last exhausted key in cooldown and fail fast with HTTP 429 when all keys are cooling down. */
 failWhenAllKeysCooling?: boolean;
 defaultProtocol?: RelayProtocol;
 defaultCurrency?: string;
 timeoutMs?: number;
 allowedExecutors?: string[];
 maxConcurrency?: number | (() => number);
 max429Retries?: number;
 backoffBaseMs?: number;
 backoffMaxMs?: number;
 concurrencyTries?: number;
 concurrencyFailFastMs?: number;
 giveUpRetryAfterS?: number;
 keyCooldownMs?: number;
 cooldownSettingKey?: string;
 /** Some providers echo sensitive authentication details in error bodies. */
 hideUpstreamErrors?: boolean;
 fetchImpl?: typeof fetch;
 sleepImpl?: (ms: number) => Promise<void>;
 nowMsImpl?: () => number;
}

const DEFAULT_TIMEOUT_MS = 1800000;
const DEFAULT_MAX_429_RETRIES = 5;
const DEFAULT_BACKOFF_BASE_MS = 1500;
const DEFAULT_BACKOFF_MAX_MS = 30000;
const DEFAULT_CONCURRENCY_TRIES = 3;
const DEFAULT_CONCURRENCY_FAIL_FAST_MS = 60000;
const DEFAULT_GIVE_UP_RETRY_AFTER_S = 600;
const DEFAULT_KEY_COOLDOWN_MS = 24 * 3600e3;
const DEFAULT_MAX_CONCURRENCY = 16;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const BLOCKED_METADATA_HOSTS = new Set([
 'metadata.google.internal',
 'metadata.goog',
 'metadata.azure.internal',
 'instance-data',
]);
const BAD_RAW_RE = /[\0\\]|\.\.|%2e|%5c/i;
const CONCURRENCY_LIMIT_RE = /concurrency_limit_exceeded|concurrent.{0,20}limit/i;
const EXHAUSTED_RE = /quota|balance|insufficient|credit|exhaust|limit.?exceed|expired|invalid.?key|unauthorized|forbidden|欠费|余额|额度|耗尽|用完|配额/i;

function isBlockedIpv4(a: number, b: number, _c: number, _d: number): boolean {
 if (a === 0) return true; // 0.0.0.0/8 unspecified
 if (a === 10) return true; // 10.0.0.0/8 RFC1918 private
 if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
 if (a === 127) return true; // 127.0.0.0/8 loopback (127.0.0.1 is whitelisted earlier)
 if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud IMDS
 if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918 private
 if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918 private
 if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
 return false;
}

function parseIpv6Groups(raw: string): number[] | null {
 const withoutZone = raw.split('%')[0];
 const parts = withoutZone.split('::');
 if (parts.length > 2) return null;
 const expand = (side: string): number[] | null => {
  if (!side) return [];
  const segs = side.split(':');
  const out: number[] = [];
  for (let i = 0; i < segs.length; i++) {
   const s = segs[i];
   if (s.includes('.')) {
    if (i !== segs.length - 1) return null;
    const oct = s.split('.').map(x => Number(x));
    if (oct.length !== 4 || oct.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    out.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]);
   } else {
    if (!/^[0-9a-f]{1,4}$/i.test(s)) return null;
    out.push(parseInt(s, 16));
   }
  }
  return out;
 };
 const left = expand(parts[0]);
 const right = parts.length === 2 ? expand(parts[1]) : [];
 if (!left || !right) return null;
 if (parts.length === 1) return left.length === 8 ? left : null;
 const missing = 8 - left.length - right.length;
 if (missing < 1) return null;
 return [...left, ...Array(missing).fill(0), ...right];
}

function isBlockedRelayHost(rawHost: string): boolean {
 const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
 if (!host) return true;
 if (BLOCKED_METADATA_HOSTS.has(host)) return true;
 if (LOOPBACK_HOSTS.has(host)) return false;
 const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
 if (v4) {
  const oct = v4.slice(1).map(Number);
  if (oct.every(n => n >= 0 && n <= 255)) return isBlockedIpv4(oct[0], oct[1], oct[2], oct[3]);
 }
 if (host.includes(':')) {
  const g = parseIpv6Groups(host);
  if (!g) return true;
  if (g.every(n => n === 0)) return true; // :: unspecified
  const first6Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  const ipv4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
  const nat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (ipv4Mapped || nat64 || (first6Zero && !(g[6] === 0 && g[7] === 1))) {
   return isBlockedIpv4(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
  }
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA private (includes fd00:ec2::254)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
 }
 return false;
}

function redactErrorText(text: string, keys: string[]): string {
 let safe = String(text || '');
 for (const k of keys) if (k) safe = safe.split(k).join('[REDACTED]');
 return safe.replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/gi, '[REDACTED]');
}

/** Parse fallback keys from an array, comma-separated string, or newline-separated string. */
export function parseKeys(v: unknown): string[] {
 if (!v) return [];
 if (Array.isArray(v)) return v.map(x => String(x || '').trim()).filter(Boolean);
 return String(v).split(/[\n,]+/).map(x => x.trim()).filter(Boolean);
}

/** Build a deduplicated key ring: primary `apiKey` first, followed by `fallbackKeys`. */
export function keyRing(config: Pick<RelayConfig, 'apiKey' | 'fallbackKeys'> | null | undefined): string[] {
 const all = [String(config?.apiKey || '').trim(), ...parseKeys(config?.fallbackKeys)];
 return [...new Set(all.filter(Boolean))];
}

/** Short non-reversible hash for storing key cooldowns without persisting raw secrets. */
export const keyHash = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 16);

/** True when the upstream HTTP status/body indicates a concurrency-limit refusal rather than bad key or quota exhaustion. */
export const isConcurrencyLimit = (text: string): boolean => CONCURRENCY_LIMIT_RE.test(String(text || ''));

/** True when the upstream HTTP status/body indicates the key is invalid, unauthorized, or out of quota/balance. */
export function isKeyExhausted(status: number, text: string): boolean {
 if (status === 401 || status === 402 || status === 403) return true;
 return status === 429 && !isConcurrencyLimit(text) && EXHAUSTED_RE.test(String(text || ''));
}

/**
 * Validate an upstream base URL for SSRF and path-traversal safety.
 * Allows `https:` to public hosts and `http:`/`https:` on loopback hosts only;
 * rejects private/link-local/unspecified/metadata IPs & hosts, embedded credentials,
 * control characters, backslashes, `..`, `%2e`, and `%5c`.
 */
export function validateUpstreamBaseUrl(rawUrl: string): URL {
 if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
  throw new Error('Upstream endpoint is required');
 }
 const raw = rawUrl.trim();
 if (BAD_RAW_RE.test(raw)) {
  throw new Error('Upstream endpoint contains disallowed characters or traversal sequence');
 }
 let url: URL;
 try {
  url = new URL(raw);
 } catch {
  throw new Error('Upstream endpoint is not a valid URL');
 }
 if (url.username || url.password) {
  throw new Error('Upstream endpoint must not contain embedded credentials');
 }
 const host = url.hostname.toLowerCase();
 if (isBlockedRelayHost(host)) {
  throw new Error('Upstream endpoint host is private, link-local, or blocked');
 }
 if (url.protocol === 'https:') return url;
 if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) return url;
 throw new Error('Upstream endpoint must use https:// (or http:// on loopback only)');
}

/** Detect API protocol from a relay path. */
export function detectProtocol(path: string, defaultProtocol: RelayProtocol = 'chat_completions'): RelayProtocol {
 const p = String(path || '').replace(/\?.*$/, '').replace(/\/+$/, '').toLowerCase();
 if (p.includes(':streamgeneratecontent') || p.includes(':generatecontent') || p.includes('/models/')) return 'gemini';
 if (p.endsWith('/responses')) return 'responses';
 if (p.endsWith('/messages')) return 'messages';
 if (p.endsWith('/chat/completions')) return 'chat_completions';
 return defaultProtocol;
}

/**
 * Resolve a relay subpath against a validated upstream base URL, preventing traversal and
 * cross-origin redirects. Deduplicates `/v1` for OpenAI/Anthropic; preserves query string
 * (stripping client `?key=`) for Gemini streaming (`?alt=sse`).
 */
export function resolveUpstreamUrl(baseUrl: string, subPath: string, protocol?: RelayProtocol): string {
 const base = validateUpstreamBaseUrl(baseUrl);
 if (typeof subPath !== 'string' || !subPath.trim()) {
  throw new Error('Relay path is required');
 }
 const rawInput = subPath.trim();
 const proto = protocol || detectProtocol(rawInput);

 let rawPath = rawInput;
 let rawSearch = '';
 if (proto === 'gemini') {
  const qi = rawInput.indexOf('?');
  if (qi >= 0) {
   rawPath = rawInput.slice(0, qi);
   const params = new URLSearchParams(rawInput.slice(qi + 1));
   params.delete('key');
   const s = params.toString();
   rawSearch = s ? `?${s}` : '';
  }
 }
 if (BAD_RAW_RE.test(rawPath) || rawPath.includes('@') || rawPath.includes('#') || (proto !== 'gemini' && rawPath.includes('?'))) {
  throw new Error('Relay path contains disallowed characters or traversal sequence');
 }
 if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
  throw new Error('Relay path must be relative');
 }

 const basePath = base.pathname.replace(/\/+$/, '');
 let clean = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
 if (proto === 'gemini') {
  // Keep Gemini paths under basePath verbatim (avoid forcing /v1 onto /v1beta).
  const target = new URL(`${base.origin}${basePath}${clean}${rawSearch}`);
  if (target.origin !== base.origin || BAD_RAW_RE.test(target.pathname)) {
   throw new Error('Resolved upstream URL failed safety check');
  }
  return target.href;
 }
 if (basePath.endsWith('/v1') && clean.startsWith('/v1/')) {
  clean = clean.slice(3);
 } else if (!basePath.endsWith('/v1') && !clean.startsWith('/v1/')) {
  clean = `/v1${clean}`;
 }
 const target = new URL(`${base.origin}${basePath}${clean}`);
 if (target.origin !== base.origin) {
  throw new Error('Resolved upstream URL changed origin');
 }
 if (BAD_RAW_RE.test(target.href)) {
  throw new Error('Resolved upstream URL contains traversal sequence');
 }
 return target.href;
}

/** Extract normalized token usage from one SSE JSON payload or final response body across all 4 protocols. */
export function extractUsageFromEvent(protocol: RelayProtocol, payload: any, current: RelayUsage = {}): RelayUsage {
 if (!payload || typeof payload !== 'object') return current;
 if (protocol === 'gemini') {
  const m = payload.usageMetadata;
  if (!m || typeof m !== 'object') return current;
  // Streaming frames may update either cumulative counter independently.
  const reasoning = Number.isFinite(m.thoughtsTokenCount) ? m.thoughtsTokenCount : current.reasoning_tokens;
  const candidates = Number.isFinite(m.candidatesTokenCount) ? m.candidatesTokenCount
   : current.output_tokens === undefined ? undefined : current.output_tokens - (current.reasoning_tokens ?? 0);
  const out = candidates === undefined && reasoning === undefined ? undefined : (candidates ?? 0) + (reasoning ?? 0);
  return {
   input_tokens: Number.isFinite(m.promptTokenCount) ? m.promptTokenCount : current.input_tokens,
   output_tokens: out, reasoning_tokens: reasoning,
   cached_tokens: Number.isFinite(m.cachedContentTokenCount) ? m.cachedContentTokenCount : current.cached_tokens,
   cache_write_tokens: current.cache_write_tokens,
  };
 }
 if (protocol === 'responses') {
  const u = payload.response?.usage || payload.usage;
  if (!u || typeof u !== 'object') return current;
  return {
   input_tokens: Number.isFinite(u.input_tokens) ? u.input_tokens : current.input_tokens,
   output_tokens: Number.isFinite(u.output_tokens) ? u.output_tokens : current.output_tokens,
   cached_tokens: Number.isFinite(u.input_tokens_details?.cached_tokens) ? u.input_tokens_details.cached_tokens : current.cached_tokens,
   cache_write_tokens: Number.isFinite(u.input_tokens_details?.cache_write_tokens) ? u.input_tokens_details.cache_write_tokens : current.cache_write_tokens,
  };
 }
 if (protocol === 'messages') {
  const merged: RelayUsage = {...current};
  const apply = (u: any) => {
   if (!u || typeof u !== 'object') return;
   if (Number.isFinite(u.input_tokens)) merged.input_tokens = u.input_tokens;
   if (Number.isFinite(u.output_tokens)) merged.output_tokens = u.output_tokens;
   const cached = u.cache_read_input_tokens ?? u.prompt_cache_hit_tokens;
   if (Number.isFinite(cached)) merged.cached_tokens = cached;
   if (Number.isFinite(u.cache_creation_input_tokens)) merged.cache_write_tokens = u.cache_creation_input_tokens;
  };
  apply(payload.message?.usage);
  apply(payload.usage);
  return merged;
 }
 // chat_completions
 const u = payload.usage;
 if (!u || typeof u !== 'object') return current;
 const inp = u.prompt_tokens ?? u.input_tokens;
 const out = u.completion_tokens ?? u.output_tokens;
 const cached = u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens;
 const written = u.prompt_tokens_details?.cache_write_tokens ?? u.cache_write_tokens;
 const outUsage: RelayUsage = {...current};
 if (Number.isFinite(inp)) outUsage.input_tokens = inp;
 if (Number.isFinite(out)) outUsage.output_tokens = out;
 if (Number.isFinite(cached)) outUsage.cached_tokens = cached;
 if (Number.isFinite(written)) outUsage.cache_write_tokens = written;
 return outUsage;
}

/** Async concurrency semaphore that queues excess requests instead of slamming upstream rate limits. */
export function createSemaphore(getLimit: () => number) {
 let active = 0;
 const queue = new Set<() => void>();
 const limit = () => {
  try { return Math.max(1, Number(getLimit()) || DEFAULT_MAX_CONCURRENCY); }
  catch { return 1; }
 };
 const tryAcquire = () => {
  if (active >= limit()) return false;
  active++;
  return true;
 };
 return {
  tryAcquire,
  acquire(signal?: AbortSignal): Promise<void> {
   if (signal?.aborted) return Promise.reject(signal.reason);
   if (tryAcquire()) return Promise.resolve();
   return new Promise<void>((resolve, reject) => {
    const admit = () => {
     signal?.removeEventListener('abort', cancel);
     resolve();
    };
    const cancel = () => {
     queue.delete(admit);
     reject(signal?.reason);
    };
    queue.add(admit);
    signal?.addEventListener('abort', cancel, {once: true});
   });
  },
  release(): void {
   const next = active <= limit() ? queue.values().next().value : undefined;
   if (next) {
    queue.delete(next);
    next();
   } else active = Math.max(0, active - 1);
  },
  stats() {
   return {active, queued: queue.size, limit: limit()};
  },
 };
}

function buildHeaders(protocol: RelayProtocol, config: RelayConfig, apiKey: string, reqHeaders: any): Record<string, string> {
 const headers: Record<string, string> = {
  'content-type': 'application/json',
  accept: String(reqHeaders?.accept || '*/*'),
 };
 if (protocol === 'messages') {
  headers['anthropic-version'] = String(reqHeaders?.['anthropic-version'] || '2023-06-01');
  if (reqHeaders?.['anthropic-beta']) headers['anthropic-beta'] = String(reqHeaders['anthropic-beta']);
  if (config.auth === 'bearer') headers.authorization = `Bearer ${apiKey}`;
  else headers['x-api-key'] = apiKey;
 } else if (protocol === 'gemini') {
  headers['x-goog-api-key'] = apiKey;
 } else {
  headers.authorization = `Bearer ${apiKey}`;
 }
 return headers;
}

function computeCost(config: RelayConfig, protocol: RelayProtocol, usage: RelayUsage) {
 const input = Number(usage.input_tokens);
 const output = Number.isFinite(usage.output_tokens) ? Number(usage.output_tokens) : 0;
 const cached = Number.isFinite(usage.cached_tokens) ? Number(usage.cached_tokens) : 0;
 const written = Number.isFinite(usage.cache_write_tokens) ? Number(usage.cache_write_tokens) : 0;
 const inputPrice = config.inputPrice || 0;
 const cachePrice = config.cachePrice || 0;
 const writePrice = config.cacheWritePrice ?? inputPrice;
 const outputPrice = config.outputPrice || 0;
 // Anthropic reports uncached input separately; OpenAI & Gemini include cached tokens in input/prompt tokens.
 const fresh = protocol === 'messages' ? input : Math.max(0, input - cached - written);
 const totalInput = protocol === 'messages' ? input + cached + written : input;
 const cost = (fresh * inputPrice + cached * cachePrice + written * writePrice + output * outputPrice) / 1e6;
 return {cost, totalInput, output, cached, written};
}

function defaultEstimate(jsonBody: string, body: any, config: RelayConfig): number {
 const maxOut = Number(body?.max_tokens ?? body?.max_output_tokens ?? body?.generationConfig?.maxOutputTokens ?? 0);
 return (Buffer.byteLength(jsonBody) / 3) * ((config.inputPrice || 0) / 1e6)
  + (Number.isFinite(maxOut) && maxOut > 0 ? maxOut : 0) * ((config.outputPrice || 0) / 1e6);
}

/**
 * Create a universal, production-grade streaming Model Relay Engine supporting OpenAI Responses,
 * OpenAI Chat Completions, Anthropic Messages, and Gemini streaming.
 */
export function createModelRelay(opts: ModelRelayOptions, onUsage?: (event: ExecutionUsage) => void | Promise<void>) {
 const provider = opts.provider || opts.id;
 const label = opts.label || opts.id;
 const defaultCurrency = (opts.defaultCurrency || 'USD').trim().toUpperCase();
 const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
 const allowed = new Set(opts.allowedExecutors || [opts.id]);
 const fetchFn: typeof fetch = opts.fetchImpl || ((input, init) => globalThis.fetch(input, init));
 const nowMs = opts.nowMsImpl || (() => Date.now());
 const max429Retries = opts.max429Retries ?? DEFAULT_MAX_429_RETRIES;
 const backoffBaseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
 const backoffMaxMs = opts.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
 const concurrencyTries = opts.concurrencyTries ?? DEFAULT_CONCURRENCY_TRIES;
 const concurrencyFailFastMs = opts.concurrencyFailFastMs ?? DEFAULT_CONCURRENCY_FAIL_FAST_MS;
 const giveUpRetryAfterS = opts.giveUpRetryAfterS ?? DEFAULT_GIVE_UP_RETRY_AFTER_S;
 const keyCooldownMs = opts.keyCooldownMs ?? DEFAULT_KEY_COOLDOWN_MS;
 const cooldownSettingKey = opts.cooldownSettingKey || `relayKeyCooldowns:${opts.id}`;

 const maxConcurrencyOpt = opts.maxConcurrency;
 const maxConcurrencyFn: () => number = typeof maxConcurrencyOpt === 'function'
  ? maxConcurrencyOpt
  : () => (typeof maxConcurrencyOpt === 'number' ? maxConcurrencyOpt : DEFAULT_MAX_CONCURRENCY);
 const sem = createSemaphore(maxConcurrencyFn);

 // Observers can be supplied by extensions. Their failures must not affect
 // routing, accounting, or the release of a request slot.
 const observe = (fn: () => unknown) => {
  try {
   const pending = fn();
   if (pending) void Promise.resolve(pending).catch(() => {});
  } catch { /* best effort */ }
 };

 // Keep local cooldowns when the host has no writable settings store.
 const memCooldowns = new Map<string, string>();
 const activeCooldowns = (): Record<string, string> => {
  const t = nowMs();
  const out: Record<string, string> = {};
  try {
   for (const [h, iso] of Object.entries(opts.getSetting?.(cooldownSettingKey, {}) || {})) {
    if (typeof iso === 'string' && Date.parse(iso) > t) out[h] = iso;
   }
  } catch { /* local cooldowns remain available */ }
  for (const [h, iso] of memCooldowns) {
   if (Date.parse(iso) > t) out[h] = iso;
   else memCooldowns.delete(h);
  }
  return out;
 };
 const markKeyCooldown = (key: string, retryAfter?: string | null) => {
  const seconds = Number(retryAfter);
  const pause = Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds * 1000, keyCooldownMs) : keyCooldownMs;
  const iso = new Date(nowMs() + pause).toISOString();
  const h = keyHash(key);
  if (opts.getSetting && opts.setSetting) {
   try {
    opts.setSetting(cooldownSettingKey, {...activeCooldowns(), [h]: iso});
    memCooldowns.delete(h);
    return;
   } catch { /* fall back to the local store */ }
  }
  memCooldowns.set(h, iso);
 };

 // Persistent concurrency outage fail-fast tracker per task.
 const concurrencyRefused = new Map<string, number>();
 const noteConcurrencyRefused = (taskId: string) => {
  const cutoff = nowMs() - concurrencyFailFastMs;
  for (const [id, at] of concurrencyRefused) {
   if (at < cutoff) concurrencyRefused.delete(id);
  }
  concurrencyRefused.set(taskId, nowMs());
 };
 const recentlyRefused = (taskId: string) => (concurrencyRefused.get(taskId) ?? -Infinity) > nowMs() - concurrencyFailFastMs;

 const reserveRow = (
  id: string,
  w: any,
  currency: string,
  jsonBody: string,
  body: any,
  config: RelayConfig,
  protocol: RelayProtocol,
 ): boolean => {
  const month = opts.monthKey();
  const budget = opts.getBudgets?.(w.space_id, body, config, protocol);
  const hasCap = budget && (budget.monthly != null || budget.spaceMonthly != null);
  const estimate = hasCap ? (budget.estimate ?? defaultEstimate(jsonBody, body, config)) : 0;

  if (!hasCap || typeof opts.db.exec !== 'function') {
   opts.db.prepare('INSERT INTO usage(id,task_id,space_id,provider,month,reserved,status,created,currency) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, w.task_id, w.space_id, provider, month, estimate, 'reserved', opts.now(), currency);
   return true;
  }

  opts.db.exec('BEGIN IMMEDIATE');
  try {
   const monthlyCurrency = String(budget.monthlyCurrency || currency).trim().toUpperCase();
   const totalRow: any = opts.db.prepare('SELECT COALESCE(SUM(cost+reserved),0) total FROM usage WHERE provider=? AND month=? AND currency=?')
    .get(provider, month, monthlyCurrency);
   const spaceRow: any = opts.db.prepare('SELECT COALESCE(SUM(cost+reserved),0) total FROM usage WHERE provider=? AND month=? AND space_id=? AND currency=?')
    .get(provider, month, w.space_id, currency);
   const total = Number(totalRow?.total || 0);
   const spaceTotal = Number(spaceRow?.total || 0);
   if ((budget.monthly != null && total + estimate > budget.monthly)
    || (budget.spaceMonthly != null && spaceTotal + estimate > budget.spaceMonthly)) {
    opts.db.exec('ROLLBACK');
    return false;
   }
   opts.db.prepare('INSERT INTO usage(id,task_id,space_id,provider,month,reserved,status,created,currency) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, w.task_id, w.space_id, provider, month, estimate, 'reserved', opts.now(), currency);
   opts.db.exec('COMMIT');
   return true;
  } catch (err) {
   if (opts.db.isTransaction) opts.db.exec('ROLLBACK');
   throw err;
  }
 };

 const handle = async (req: any, reply: any, w: any, subPath: string, recheck?: () => void) => {
  if (!allowed.has(w?.task?.executor)) {
   return reply.code(403).send({error: tr("This harness cannot use the {label} endpoint.", "当前执行器不允许使用 {label} 接口", {label})});
  }
  const config = opts.getConfig(w.space_id);
  const ring = keyRing(config);
  if (!ring.length || !config?.endpoint) {
   return reply.code(409).send({error: tr("Missing {label} model configuration.", "缺少 {label} 模型配置", {label})});
  }
  const protocol = detectProtocol(subPath, config.provider === 'anthropic' ? 'messages' : (opts.defaultProtocol || 'chat_completions'));
  let url: string;
  try {
   url = resolveUpstreamUrl(config.endpoint, subPath, protocol);
  } catch (err: any) {
   return reply.code(400).send({error: {message: String(err?.message || 'Invalid upstream URL')}});
  }

  const body = req.body && typeof req.body === 'object' ? {...req.body} : {};
  if (opts.beforeRequest) {
   const rejected = await opts.beforeRequest({req, body, config, worker: w, protocol, subPath});
   if (rejected) {
    if (rejected.headers) {
     for (const [k, v] of Object.entries(rejected.headers)) reply.header(k, v);
    }
    return reply.code(rejected.status).send(rejected.body);
   }
  }
  if (config.model && protocol !== 'gemini') body.model = config.model;
  if (opts.adjustRequest) opts.adjustRequest(body, config, w, protocol);

  if (recentlyRefused(w.task_id)) {
   const errPayload = protocol === 'messages'
    ? {type: 'error', error: {type: 'rate_limit_error', message: tr("concurrency_limit_exceeded (the service keeps rejecting concurrent requests, switching harnesses)", "concurrency_limit_exceeded（模型服务持续拒绝并发，本轮交给其他执行器）")}}
    : {error: {type: 'rate_limit_error', message: tr("concurrency_limit_exceeded (the service keeps rejecting concurrent requests, switching harnesses)", "concurrency_limit_exceeded（模型服务持续拒绝并发，本轮交给其他执行器）")}};
   return reply.code(429)
    .header('retry-after', String(giveUpRetryAfterS))
    .send(errPayload);
  }

  const candidatesNow = () => {
   const cools = activeCooldowns();
   const ready = ring.filter(k => !cools[keyHash(k)]);
   return ready.length || opts.failWhenAllKeysCooling ? ready : ring;
  };
  const cooling = () => {
   const errPayload = protocol === 'messages'
    ? {type: 'error', error: {type: 'rate_limit_error', message: tr("All model keys are cooling down.", "模型凭据均在冷却中。")}}
    : {error: {type: 'rate_limit_error', message: tr("All model keys are cooling down.", "模型凭据均在冷却中。")}};
   return reply.code(429)
    .header('retry-after', String(giveUpRetryAfterS))
    .send(errPayload);
  };
  let candidates = candidatesNow();
  if (!candidates.length) return cooling();

  const jsonBody = JSON.stringify(body);
  const currency = String(config.currency || defaultCurrency).trim().toUpperCase();
  const id = randomUUID();

  if (!reserveRow(id, w, currency, jsonBody, body, config, protocol)) {
   return reply.code(402).send({error: tr("{label} monthly budget exceeded, including in-flight reservations.", "{label} 月度预算不足，包含在途预留费用", {label})});
  }

  const started = nowMs();
  // Build events from host routing metadata and normalized counters only.
  // No request body, client model name, connection, key, URL or response text.
  const report = (result: Settlement) => {
   if (!onUsage) return;
   const event = Object.freeze({
    ...result, id, taskId: w.task_id, spaceId: w.space_id, harness: w.task.executor, role: w.task.execution_role ?? null,
    sessionTag: w.task.session_key
     ? createHash('sha256').update(JSON.stringify([w.space_id, w.task.session_key])).digest('hex').slice(0, 32)
     : null,
    profileId: w.task.execution_profile ?? null, providerId: w.task.execution_provider ?? null,
    model: config.model || null, protocol, ts: opts.now(), elapsedMs: Math.max(0, nowMs() - started), currency,
   });
   observe(() => onUsage(event));
  };
  const costFn = opts.computeCost || computeCost;
  const settle = (usage: RelayUsage) => {
   if (Number.isFinite(usage.input_tokens)) {
    let totals: RelayCost;
    try {
     totals = costFn(config, protocol, usage);
     if (![totals.cost,totals.totalInput,totals.output,totals.cached,totals.written].every(n=>Number.isFinite(n)&&n>=0)) throw Error();
    } catch {
     opts.db.prepare("UPDATE usage SET reserved=0,status='usage_unknown' WHERE id=?").run(id);
     report({status:'usage_unknown'});
     return;
    }
    opts.db.prepare("UPDATE usage SET reserved=0,cost=?,input_tokens=?,output_tokens=?,cached_tokens=?,status='settled' WHERE id=?")
     .run(totals.cost, totals.totalInput, totals.output, totals.cached, id);
    observe(() => opts.clearHarnessDown(opts.id));
    report({status:'settled', inputTokens:totals.totalInput, outputTokens:totals.output,
     cacheReadTokens:totals.cached, cacheWriteTokens:totals.written, cost:totals.cost});
   } else {
    opts.db.prepare("UPDATE usage SET reserved=0,status='usage_unknown' WHERE id=?").run(id);
    report({status:'usage_unknown'});
   }
  };

  const abortCtl = new AbortController();
  const timeoutTimer = setTimeout(() => abortCtl.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  timeoutTimer.unref?.();
  let acquired = false;
  let released = false;
  let finished = false;
  let closedEarly = false;
  let dispatched = false;
  let node: Readable | null = null;
  let pass: Transform | null = null;

  const free = () => {
   if (acquired && !released) {
    released = true;
    sem.release();
   }
  };
  const incomplete = (status:'rejected'|'outcome_unknown' = dispatched ? 'outcome_unknown' : 'rejected') => {
   cleanupListeners();
   free();
   if (finished) return;
   finished = true;
   opts.db.prepare(status==='rejected'
    ? "UPDATE usage SET reserved=0,status='rejected' WHERE id=?"
    : "UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id);
   report({status});
  };
  const onClose = () => {
   if (finished || reply?.raw?.writableEnded) return;
   closedEarly = true;
   abortCtl.abort();
   if (node && !node.destroyed) node.destroy();
   if (pass && !pass.destroyed) pass.destroy();
   incomplete();
  };
  const cleanupListeners = () => {
   clearTimeout(timeoutTimer);
   if (reply?.raw && typeof reply.raw.off === 'function') reply.raw.off('close', onClose);
   else if (reply?.raw && typeof reply.raw.removeListener === 'function') reply.raw.removeListener('close', onClose);
  };
  // Register close listener BEFORE acquiring semaphore so disconnect while queued or in-flight aborts and frees everything.
  if (reply?.raw && typeof reply.raw.on === 'function') reply.raw.on('close', onClose);

  const unavailable = () => {
   incomplete();
   if (closedEarly || reply?.raw?.destroyed) return;
   const timedOut=abortCtl.signal.aborted;
   return reply.code(timedOut ? 504 : 502).send({error:{message:timedOut
    ? tr("The model request timed out.", "模型请求超时")
    : tr("Could not connect to the model service.", "模型服务连接失败")}});
  };

  let upstream!: Response;
  let lastErrorText = '';
  let requestBody = jsonBody;
  let rewritten = false;

  try {
   const queued = !sem.tryAcquire();
   if (queued) await sem.acquire(abortCtl.signal);
   acquired = true;
   if (closedEarly || reply?.raw?.destroyed || abortCtl.signal.aborted) return unavailable();
   if (queued) {
    // The previous request may have exhausted a key while we waited.
    candidates = candidatesNow();
    if (!candidates.length) {
     incomplete('rejected');
     return cooling();
    }
   }

   // Route every fetch through the same checks, including a compatibility
   // rewrite. A lost response after such a retry has an uncertain outcome.
   attempts: for (let ci = 0; ci < candidates.length; ci++) {
    const curKey = candidates[ci];
    const headers = buildHeaders(protocol, config, curKey, req.headers);
    for (let attempt = 0; ; attempt++) {
     if (closedEarly || reply?.raw?.destroyed || abortCtl.signal.aborted) return unavailable();
     if (queued || dispatched || opts.beforeRequest) {
      try {
       recheck?.();
       const live = opts.getConfig(w.space_id);
       if (!live || live.endpoint !== config.endpoint || live.model !== config.model ||
           live.provider !== config.provider || !keyRing(live).includes(curKey)) throw new Error();
      } catch {
       incomplete('rejected');
       return reply.code(403).send({error:tr("The execution grant or connection has changed.", "执行授权或连接已变更")});
      }
     }
     dispatched = true;
     upstream = await fetchFn(url, {
      method: 'POST', headers, body: requestBody, redirect: 'error', signal: abortCtl.signal,
     });
     if (closedEarly || reply?.raw?.destroyed || abortCtl.signal.aborted) {
      await upstream.body?.cancel().catch(()=>{});
      return unavailable();
     }
     if (upstream.ok && upstream.body) break attempts;
     lastErrorText = await upstream.text();
     if (closedEarly || reply?.raw?.destroyed || abortCtl.signal.aborted) return unavailable();
     const exhausted = isKeyExhausted(upstream.status,lastErrorText);
     if (upstream.status === 429 && !exhausted) {
      const tries = isConcurrencyLimit(lastErrorText) ? concurrencyTries : max429Retries + 1;
      if (attempt + 1 < tries) {
       const waitMs = Math.min(backoffMaxMs, backoffBaseMs * 2 ** attempt) + Math.floor(Math.random() * 500);
       if (opts.sleepImpl) await opts.sleepImpl(waitMs);
       else await delay(waitMs,undefined,{signal:abortCtl.signal});
       continue;
      }
     }
     if (!rewritten && opts.retryBodyOnError) {
      try {
       const adjusted=opts.retryBodyOnError({status:upstream.status,errorText:lastErrorText,body,config,worker:w,protocol});
       if (adjusted!=null) {
        requestBody=JSON.stringify(adjusted);
        rewritten=true;
        continue;
       }
      } catch { /* Keep the original rejection. */ }
     }
     if (exhausted) {
      const hasNext=ci+1<candidates.length;
      if (hasNext||opts.failWhenAllKeysCooling) markKeyCooldown(curKey,upstream.headers.get('retry-after'));
      if (hasNext) {
       observe(() => opts.event?.('system', tr("{label} key #{second} is unavailable or out of quota (HTTP {status}). Switched to key #{fourth}.", "{label} Key #{second} 不可用或额度耗尽（HTTP {status}），已切换至备用 Key #{fourth}", {label, second:ring.indexOf(curKey)+1, status:upstream.status, fourth:ring.indexOf(candidates[ci+1])+1}), w.space_id, w.task_id));
       continue attempts;
      }
     }
     break attempts;
    }
   }
  } catch { return unavailable(); }

  if (!upstream.ok || !upstream.body) {
   incomplete('rejected');
   const safeErrorText = redactErrorText(lastErrorText, ring);
   observe(() => opts.onUpstreamError?.({
     status:upstream.status, errorText:safeErrorText, safeErrorText, body,
     requestBytes:Buffer.byteLength(requestBody), config, worker:w, protocol,
   }));
   observe(() => opts.keyRefused(opts.id, upstream.status, safeErrorText, w.space_id, w.task_id));
   const publicError = opts.hideUpstreamErrors
    ? JSON.stringify({error: {message: tr("Model service returned HTTP {status}.", "模型服务返回 HTTP {status}", {status: upstream.status})}})
    : safeErrorText;
   observe(() => opts.event?.('error', tr("{label} model service returned {status}: {third}", "{label} 模型服务返回 {status}：{third}", {label, status: upstream.status, third: publicError.slice(0, 200)}), w.space_id, w.task_id));
   if (upstream.status === 429 && isConcurrencyLimit(lastErrorText)) {
    noteConcurrencyRefused(w.task_id);
    return reply.code(429)
     .header('retry-after', String(giveUpRetryAfterS))
     .header('content-type', 'application/json')
     .send(publicError);
   }
   return reply.code(upstream.status)
    .header('content-type', opts.hideUpstreamErrors ? 'application/json' : upstream.headers.get('content-type') || 'application/json')
    .send(publicError);
  }

  const ctype = upstream.headers.get('content-type') || '';
  if (!ctype.includes('event-stream')) {
   let text: string;
   try {
    text = await upstream.text();
    if (finished) return;
   } catch {
    incomplete();
    if (closedEarly || reply?.raw?.destroyed) return;
    return reply.code(502).send({error: {message: tr("The model service response was interrupted.", "模型服务响应中断")}});
   }
   finished = true;
   cleanupListeners();
   free();
   let usage: RelayUsage = {};
   try { usage = extractUsageFromEvent(protocol, JSON.parse(text), usage); } catch { /* leave empty */ }
   settle(usage);
   return reply.header('content-type', ctype || 'application/json').send(text);
  }

  const dec = new StringDecoder('utf8');
  try { node = Readable.fromWeb(upstream.body as any); }
  catch { return unavailable(); }
  let buf = '';
  let usage: RelayUsage = {};
  const inspectLine = (line: string) => {
   if (!line.startsWith('data:')) return;
   const data = line.slice(5).trim();
   if (!data || data === '[DONE]') return;
   try {
    usage = extractUsageFromEvent(protocol, JSON.parse(data), usage);
   } catch { /* Non-JSON SSE lines carry no usage. */ }
  };

  let transformEvent: ((block:string)=>string) | undefined;
  try { transformEvent=opts.createSseEventTransformer?.({protocol, config, worker:w}); }
  catch { node.destroy(); return unavailable(); }
  const consume=(finishedReading:boolean)=>{
   // Normalize after joining chunks. A CRLF pair may straddle the boundary.
   buf=buf.replace(/\r\n/g,'\n');
   let out='';
   const boundary=transformEvent?'\n\n':'\n';
   let sep;
   while ((sep=buf.indexOf(boundary))>=0 || (finishedReading&&buf.length)) {
    const end=sep<0?buf.length:sep+boundary.length;
    const block=buf.slice(0,end);
    buf=buf.slice(end);
    // Bill what the provider returned, independently of client adaptation.
    for(const line of block.split('\n'))inspectLine(line);
    if(transformEvent)out+=transformEvent(block);
   }
   return out;
  };
  pass = new Transform({
   transform(chunk: Buffer, _enc, cb) {
    try {
     buf+=dec.write(chunk);
     const out=consume(false);
     cb(null,transformEvent?out:chunk);
    } catch { cb(new Error('Model event transformation failed')); }
   },
   flush(cb) {
    try {
     buf+=dec.end();
     cb(null,consume(true));
    } catch { cb(new Error('Model event transformation failed')); }
   },
  });

  if (closedEarly) {
   node.destroy();
   pass.destroy();
   incomplete();
   return;
  }

  node.on('error', (err: any) => {
   incomplete();
   pass?.destroy(err);
  });
  pass.on('end', () => {
   if (!finished && !closedEarly) {
    finished = true;
    cleanupListeners();
    free();
    settle(usage);
   }
  });
  pass.on('close', () => {
   if (!finished) {
    node?.destroy();
    incomplete();
   }
  });
  node.pipe(pass);
  return reply.header('content-type', ctype).header('cache-control', 'no-cache').send(pass);
 };

 type WorkerAuth = {worker: (req: any, opts?: boolean | {allowCheckpoint?: boolean; fresh?: boolean}) => any};
 const makeRecheck = (req: any, w: any, worker: WorkerAuth['worker']) => () => {
  const current = worker(req, {fresh: true});
  if (current.task_id !== w.task_id || current.space_id !== w.space_id || current.task.executor !== w.task.executor ||
      current.task.attempts !== w.task.attempts || current.task.status !== w.task.status ||
      current.task.execution_binding !== w.task.execution_binding) throw new Error(tr("Execution grant updated.", "执行授权已更新"));
 };

 const register = (
  broker: FastifyInstance,
  routePrefix: string,
  {worker}: WorkerAuth,
  dispatch = handle,
 ) => {
  const prefix = routePrefix.replace(/\/+$/, '');
  broker.post(`${prefix}/*`, {bodyLimit: 64 * 1024 * 1024}, async (req: any, reply) => {
   const w = worker(req);
   const raw = String(req.params?.['*'] || '');
   const qi = String(req.url || '').indexOf('?');
   const search = qi >= 0 ? String(req.url).slice(qi) : '';
   return dispatch(req, reply, w, `/${raw}${search}`, makeRecheck(req, w, worker));
  });
 };

 const registerRoute = (
  broker: FastifyInstance,
  routePath: string,
  {worker}: WorkerAuth,
  subPath = routePath,
  dispatch = handle,
 ) => {
  broker.post(routePath, {bodyLimit: 64 * 1024 * 1024}, async (req: any, reply) => {
   const w = worker(req);
   return dispatch(req, reply, w, subPath, makeRecheck(req, w, worker));
  });
 };

 const getKeyRingStatus = (spaceId = 'private') => {
  const cfg = opts.getConfig(spaceId);
  const ring = keyRing(cfg);
  const cools = activeCooldowns();
  return ring.map((k, i) => ({index: i + 1, hash: keyHash(k), cooldownUntil: cools[keyHash(k)] || null}));
 };

 const hasAvailableKey = (spaceId = 'private') => getKeyRingStatus(spaceId).some(k => !k.cooldownUntil);

 return {handle, register, registerRoute, getKeyRingStatus, hasAvailableKey, stats: () => sem.stats()};
}
