// Dashboard routes of the weixin channel — WeChat: QR login (whoever scans owns the bot).
// Dashboard API: Scenes and their connections: Feishu/QQ/WeChat/GitLab configuration, the dashboard sign-in app, WeChat QR login, QQ binding, Feishu user authorization.
import {weixinLoginStart, weixinLoginState, weixinLoginVerify} from './weixin.ts';
import {restartConnectors, sceneWith, requireFullOwner} from '../../core/sdk.ts';
import type {FastifyInstance} from 'fastify';

export function weixinRoutes(app: FastifyInstance) {
// WeChat: the owner scans a QR code with WeChat; whoever scans becomes the owner of this bot.
// The QR link is rendered here as an image, so the page needs no QR library.
const withQr = async (s: any) => s?.qrUrl && ['waiting', 'scanned', 'need_verify'].includes(s.phase) ? {...s, qrImage: await (await import('qrcode')).default.toDataURL(s.qrUrl, {margin: 1, width: 240})} : s;
app.post('/api/weixin/:space/login', async (req: any) => {
 requireFullOwner(req);
 const space = sceneWith(req, 'weixin');
 return withQr(await weixinLoginStart(space, async () => { await restartConnectors(space, 'weixin'); }));
});
app.get('/api/weixin/:space/login', async (req: any) => {
 requireFullOwner(req);
 return withQr(weixinLoginState(sceneWith(req, 'weixin'))).then((s: any) => s || {phase: 'idle'});
});
app.post('/api/weixin/:space/login/verify', async (req: any) => {
 requireFullOwner(req);
 return weixinLoginVerify(sceneWith(req, 'weixin'), String(req.body?.code || '').trim());
});

}
