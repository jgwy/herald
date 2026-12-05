// Dashboard routes of the feishu channel — Feishu: the owner's user authorization for the bot's CLI (device flow).
// Dashboard API: Scenes and their connections: Feishu/QQ/WeChat/GitLab configuration, the dashboard sign-in app, WeChat QR login, QQ binding, Feishu user authorization.
import {db, credential, saveCredential, event, sceneWith} from '../../core/sdk.ts';
import {runLark} from './lark.ts';

import type {FastifyInstance} from 'fastify';

export function feishuRoutes(app: FastifyInstance) {
// Feishu user authorization for the bot's CLI (device flow): start → owner scans → finish verifies it is the owner.
function deepField(value: any, key: string): any {
 if (value && typeof value === 'object') {
  if (typeof value[key] === 'string') return value[key];
  for (const v of Object.values(value)) {
   const hit = deepField(v, key);
   if (hit) return hit;
  }
 }
}

app.post('/api/lark/:space/auth/start', async (req: any, reply) => {
 const space = sceneWith(req, 'feishu');
 // Ask only for scopes the app already has, so the consent page never lists permissions the tenant admin has not approved.
 const appScopes = deepField(await runLark(space, ['auth', 'scopes', '--json']), 'userScopes');
 const scopeArgs = Array.isArray(appScopes) && appScopes.length ? ['--scope', appScopes.join(' ')] : ['--domain', 'all'];
 const r = await runLark(space, ['auth', 'login', ...scopeArgs, '--no-wait', '--json']);
 if (!r.ok) return reply.code(409).send({error: r.error?.message || '飞书授权未启动，请检查应用权限'});
 const url = deepField(r, 'verification_url') || deepField(r, 'verification_uri_complete');
 const code = deepField(r, 'device_code');
 if (!url || !code) return reply.code(409).send({error: 'CLI 未返回完整授权信息'});
 saveCredential(space, 'feishu_auth', {code, expires: Date.now() + 15 * 60000});
 const qr = await runLark(space, ['auth', 'qrcode', url, '--output', 'qr.png']);
 return {url, qr: qr.qr};
});

app.post('/api/lark/:space/auth/finish', async (req: any, reply) => {
 const space = sceneWith(req, 'feishu');
 const auth = credential(space, 'feishu_auth');
 if (!auth || auth.expires < Date.now()) return reply.code(409).send({error: '授权已过期，请重新开始'});
 // One short poll per click: a confirmed authorization completes in seconds; otherwise answer "not yet" instead of hanging.
 const r = await runLark(space, ['auth', 'login', '--device-code', auth.code], undefined, undefined, {timeoutMs: 20000});
 // The poll can time out right after Feishu issued the token: trust a verified saved login instead.
 const saved = r.ok ? null : await runLark(space, ['auth', 'status', '--json', '--verify']);
 const savedVerified = deepField(saved, 'openId') && (saved.verified || saved.data?.verified);
 if (!r.ok && !savedVerified) return reply.code(409).send({error: r.error?.message || '还没收到飞书那边的确认：请在飞书里点确认授权，几秒后再点这里'});
 const identity = await runLark(space, ['auth', 'status', '--json', '--verify']);
 const openId = deepField(identity, 'openId');
 if (!openId || openId !== credential(space, 'feishu')?.ownerId) {
  // Someone else authorized: drop the CLI login so their token is never used.
  db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space, 'feishu_cli');
  return reply.code(409).send({error: '授权用户与绑定的本人 Open ID 不一致，请核对身份后重新授权'});
 }
 db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space, 'feishu_auth');
 event('auth', '飞书用户授权完成', space);
 return {ok: true};
});

app.post('/api/lark/:space/auth/status', async (req: any) => {
 const r = await runLark(sceneWith(req, 'feishu'), ['auth', 'status', '--json', '--verify']);
 return {
  ok: r.ok,
  identity: r.identity || r.data?.identity,
  verified: r.verified || r.data?.verified,
  user: r.identities?.user?.userName || r.data?.identities?.user?.userName,
 };
});

}
