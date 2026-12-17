// Mounting extensions' webhooks (with body and rate limits) and CLI routes, starting them, and the CLI client text
// they extend (cliText, cliScripts). Part of the extensions facade (extensions.ts).
import {mountIsolated} from './isolate.ts';
import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {type FastifyInstance} from 'fastify';
import {profile, utcLabel} from './profile.mjs';
import {installedExtensions, saveInstalled} from './ext-store.ts';
import {BOOT_OK_MS, extensions} from './extension-loader.ts';
import {type CliContext, type HeraldExtension} from './extension-types.ts';
export const HOOK_PREFIX = '/api/hooks/';
const HOOK_BODY_DEFAULT = 64 * 1024;
const HOOK_BODY_MIN = 1024;
const HOOK_BODY_MAX = 1024 * 1024;
const HOOK_PER_MINUTE_DEFAULT = 60;
const HOOK_PER_MINUTE_MAX = 600;
const MINUTE_MS = 60000;

function clamp(value: any, min: number, max: number, fallback: number) {
 if (value === null || value === undefined) return fallback;
 const n = Number(value);
 if (!Number.isFinite(n)) return fallback;
 return Math.min(max, Math.max(min, Math.floor(n)));
}

/** The limits an extension's hooks run under. */
export function hookLimits(e: HeraldExtension) {
 const bodyLimit = clamp(e.hookLimits?.bodyLimit, HOOK_BODY_MIN, HOOK_BODY_MAX, HOOK_BODY_DEFAULT);
 const perMinute = clamp(e.hookLimits?.perMinute, 1, HOOK_PER_MINUTE_MAX, HOOK_PER_MINUTE_DEFAULT);
 return {bodyLimit, perMinute};
}

/** Each extension's hooks in a scope of their own: raw bodies, its own body and rate limits, prefix /api/hooks/<name>. */
export function mountHooks(app: FastifyInstance) {
 for (const e of extensions) {
  if (!e.hooks) continue;
  const {bodyLimit, perMinute} = hookLimits(e);
  // In its own isolated scope like every plug-in route (core/isolate.ts): a hooks() that throws fails only this extension.
  mountIsolated(app, `extension ${e.name}`, scope => {
   // Raw bytes for every content type: the extension verifies a signature over exactly what was sent.
   scope.removeAllContentTypeParsers();
   scope.addContentTypeParser('*', {parseAs: 'buffer', bodyLimit}, (_req, body, done) => done(null, body));
   // One fixed one-minute window per extension: a webhook sender may use many addresses, so a per-extension budget
   // is what protects the service (the global per-IP limit does not count hooks).
   let minute = 0;
   let count = 0;
   scope.addHook('onRequest', async (_req, reply) => {
    const current = Math.floor(Date.now() / MINUTE_MS);
    if (current !== minute) {
     minute = current;
     count = 0;
    }
    count += 1;
    if (count <= perMinute) return;
    const retryAfter = 60 - Math.floor(Date.now() / 1000) % 60;
    return reply.code(429).header('retry-after', String(retryAfter)).send({error: '请求过于频繁'});
   });
   scope.addHook('preHandler', async req => {
    if (req.body === undefined || req.body === null) (req as any).body = Buffer.alloc(0);
   });
   e.hooks!(scope);
  }, {prefix: HOOK_PREFIX + e.name});
 }
}
export function mountCliRoutes(app: FastifyInstance, ctx: CliContext) { for (const e of extensions) if (e.cliRoutes) mountIsolated(app, `extension ${e.name}`, s => e.cliRoutes!(s, ctx)); }
export async function startExtensions() {
 // Up for a minute with them running: the crash counter of the self-installed ones starts over.
 setTimeout(() => {
  const list = installedExtensions();
  if (!Object.values(list).some(x => x.boots)) return;
  for (const x of Object.values(list)) x.boots = 0;
  saveInstalled(list);
 }, BOOT_OK_MS).unref();
 for (const e of extensions) { try { await e.start?.(); } catch (err: any) { console.error(`[extension ${e.name}] start`, String(err?.message || err).slice(0, 400)); } }
}

/** Public executable. Its update source is fixed when the deployment serves it. */
export function cliText(server = String(profile.publicUrl || '')) {
 return readFileSync(resolve('channels/cli/herald.mjs'), 'utf8')
  .replace("const RELEASE_SERVER = 'http://127.0.0.1:18760';", () => 'const RELEASE_SERVER = ' + JSON.stringify(server || 'http://127.0.0.1:18760') + ';')
  .replace("const RELEASE_ZONE = 'UTC+8';", () => 'const RELEASE_ZONE = ' + JSON.stringify(utcLabel()) + ';');
}

/** Source for one authenticated invocation. Unclassified extension clients default to owner-only. */
export function cliScripts(tier: string): string[] {
 if (tier !== 'owner' && tier !== 'friend') return [];
 const scripts: string[] = [];
 for (const e of extensions) {
  const files = [];
  if (tier === 'owner' || e.manifest.cliTier === 'friend') files.push('cli.mjs');
  if (tier === 'owner') files.push('cli.owner.mjs');
  for (const file of files) {
   const path = join(e.dir, file);
   if (existsSync(path)) scripts.push(readFileSync(path, 'utf8'));
  }
 }
 return scripts;
}
