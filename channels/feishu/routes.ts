// Dashboard routes of the feishu channel — Feishu: the owner's user authorization for the bot's CLI (device flow).
// Dashboard API: Scenes and their connections: Feishu/QQ/WeChat/GitLab configuration, the dashboard sign-in app, WeChat QR login, QQ binding, Feishu user authorization.
import {t as tr, localeForOrigin, translate} from '../../core/sdk.ts';
import {db, credential, saveCredential, event, sceneWith, enqueue, ownerInbox, ownerDestination, OWNER, requireFullOwner} from '../../core/sdk.ts';
import {runLark} from './lark.ts';

import type {FastifyInstance} from 'fastify';

// Active device-flow pollers keyed by space so re-starting replaces any earlier timer cleanly.
const pollers = new Map<string, ReturnType<typeof setInterval>>();
const stopPoller = (space: string) => {
 const t = pollers.get(space);
 if (t) { clearInterval(t); pollers.delete(space); }
};

export function deepString(value: any, key: string): string | undefined {
 if (value && typeof value === 'object' && !Array.isArray(value)) {
  if (typeof value[key] === 'string' && value[key]) return value[key];
  for (const v of Object.values(value)) {
   const hit = deepString(v, key);
   if (hit) return hit;
  }
 }
 return undefined;
}

export function deepArray(value: any, key: string): any[] | undefined {
 if (value && typeof value === 'object' && !Array.isArray(value)) {
  if (Array.isArray(value[key])) return value[key];
  for (const v of Object.values(value)) {
   const hit = deepArray(v, key);
   if (hit) return hit;
  }
 }
 return undefined;
}

/** Extracts ONLY the authorized user identity from `lark-cli auth status --json --verify` (never bot openId). */
export function extractLarkUserIdentity(res: any): {openId?: string, userName?: string, verified: boolean} {
 const user = res?.identities?.user || res?.data?.identities?.user;
 const openId = typeof user?.openId === 'string' && user.openId ? user.openId : undefined;
 const userName = typeof user?.userName === 'string' && user.userName ? user.userName : undefined;
 const verified = Boolean(openId && (res?.verified || res?.data?.verified || user?.verified));
 return {openId, userName, verified};
}

function finalizeFeishuUserAuth(space: string, identity: any): {ok: true} | {ok: false, error: string} {
 const user = extractLarkUserIdentity(identity);
 if (!user.openId || user.openId !== credential(space, 'feishu')?.ownerId) {
  // Someone else authorized (or no user identity): drop the CLI login so their token is never used.
  db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space, 'feishu_cli');
  return {ok: false, error: tr('The signed-in account does not match the owner’s Open ID. Check the account and authorize again.','授权用户与绑定的本人 Open ID 不一致，请核对身份后重新授权')};
 }
 db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space, 'feishu_auth');
 event('auth', tr('Feishu user authorization completed.','飞书用户授权完成'), space);
 return {ok: true};
}

function startAutoPoll(space: string, code: string, expires: number) {
 stopPoller(space);
 const stopAt = Math.min(expires, Date.now() + 5 * 60e3);
 let busy = false;
 const timer = setInterval(async () => {
  if (busy) return;
  if (Date.now() > stopAt) { stopPoller(space); return; }
  const cur = credential(space, 'feishu_auth');
  if (!cur || cur.code !== code) { stopPoller(space); return; }
  busy = true;
  try {
   const r = await runLark(space, ['auth', 'login', '--device-code', code], undefined, undefined, {timeoutMs: 12000});
   const identity = await runLark(space, ['auth', 'status', '--json', '--verify']);
   const user = extractLarkUserIdentity(identity);
   if (!r.ok && !user.verified) return;
   stopPoller(space);
   const done = finalizeFeishuUserAuth(space, identity);
   const feishu = credential(space, 'feishu');
   const to = (feishu?.enabled && feishu?.ownerId ? ownerDestination(space, 'feishu', feishu) : null) || ownerInbox();
   if (done.ok && to) {
    enqueue(to, translate(localeForOrigin(to,space),'Feishu authorization completed for {user} ({space}).','飞书用户授权已完成（{space}，{user}）。',{space,user:user.userName||OWNER}), {kind: 'notice'});
   } else if (!done.ok) {
    db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space, 'feishu_auth');
    event('auth', tr('Feishu verification failed: ','飞书自动授权校验未通过：')+done.error, space);
   }
  } catch { /* Retry on next poll tick until stopAt. */ }
  finally { busy = false; }
 }, 4000);
 timer.unref?.();
 pollers.set(space, timer);
}

export function feishuRoutes(app: FastifyInstance) {
// Feishu user authorization for the bot's CLI (device flow): start → owner scans → auto-poll or finish verifies it is the owner.
app.post('/api/lark/:space/auth/start', async (req: any, reply) => {
 requireFullOwner(req);
 const space = sceneWith(req, 'feishu');
 // Ask only for scopes the app already has, so the consent page never lists permissions the tenant admin has not approved.
 const appScopes = deepArray(await runLark(space, ['auth', 'scopes', '--json']), 'userScopes');
 const scopeArgs = appScopes && appScopes.length ? ['--scope', appScopes.join(' ')] : ['--domain', 'all'];
 const r = await runLark(space, ['auth', 'login', ...scopeArgs, '--no-wait', '--json']);
 if (!r.ok) return reply.code(409).send({error: r.error?.message || tr('Could not start Feishu authorization. Check the app permissions.','飞书授权未启动，请检查应用权限')});
 const url = deepString(r, 'verification_url') || deepString(r, 'verification_uri_complete');
 const code = deepString(r, 'device_code');
 if (!url || !code) return reply.code(409).send({error: tr('The CLI returned incomplete authorization details.','CLI 未返回完整授权信息')});
 const expires = Date.now() + 15 * 60000;
 saveCredential(space, 'feishu_auth', {code, expires});
 startAutoPoll(space, code, expires);
 const qr = await runLark(space, ['auth', 'qrcode', url, '--output', 'qr.png']);
 return {url, qr: qr.qr};
});

app.post('/api/lark/:space/auth/finish', async (req: any, reply) => {
 requireFullOwner(req);
 const space = sceneWith(req, 'feishu');
 const auth = credential(space, 'feishu_auth');
 if (!auth || auth.expires < Date.now()) { stopPoller(space); return reply.code(409).send({error: tr('Authorization expired. Start again.','授权已过期，请重新开始')}); }
 // One short poll per click: a confirmed authorization completes in seconds; otherwise answer "not yet" instead of hanging.
 const r = await runLark(space, ['auth', 'login', '--device-code', auth.code], undefined, undefined, {timeoutMs: 20000});
 // The poll can time out right after Feishu issued the token: trust a verified saved user login instead.
 const identity = await runLark(space, ['auth', 'status', '--json', '--verify']);
 const savedUser = extractLarkUserIdentity(identity);
 if (!r.ok && !savedUser.verified) return reply.code(409).send({error: r.error?.message || tr('Waiting for confirmation. Approve in Feishu, wait a few seconds, then try again.','还没收到飞书那边的确认：请在飞书里点确认授权，几秒后再点这里')});
 stopPoller(space);
 const done = finalizeFeishuUserAuth(space, identity);
 if (!done.ok) return reply.code(409).send({error: done.error});
 return {ok: true};
});

app.post('/api/lark/:space/auth/status', async (req: any) => {
 requireFullOwner(req);
 const r = await runLark(sceneWith(req, 'feishu'), ['auth', 'status', '--json', '--verify']);
 const user = extractLarkUserIdentity(r);
 return {
  ok: r.ok,
  identity: r.identity || r.data?.identity,
  verified: user.verified || !!(r.verified || r.data?.verified),
  user: user.userName,
 };
});

}
