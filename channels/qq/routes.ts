// Dashboard routes of the qq channel — QQ: binding the owner (「绑定 <code>」 in a private chat).
// Dashboard API: Scenes and their connections: Feishu/QQ/WeChat/GitLab configuration, the dashboard sign-in app, WeChat QR login, QQ binding, Feishu user authorization.
import {t as tr} from '../../core/sdk.ts';
import {randomInt} from 'node:crypto';
import {credential, setSetting, sceneWith, requireFullOwner} from '../../core/sdk.ts';
import type {FastifyInstance} from 'fastify';

export function qqRoutes(app: FastifyInstance) {
// QQ gives no stable user names; the owner binds by sending「绑定 <code>」to the bot in a private chat.
app.post('/api/qq/:space/bind', async (req: any, reply) => {
 requireFullOwner(req);
 const space = sceneWith(req, 'qq');
 const appId = credential(space,'qq')?.appId;
 if (!appId) return reply.code(409).send({error: tr('Save your QQ bot settings first.','请先保存 QQ 机器人配置')});
 const code = String(randomInt(100000, 1000000));
 setSetting('qqBind', {space, appId, code, expires: Date.now() + 15 * 60000});
 return {code, expiresInMinutes: 15};
});

}
