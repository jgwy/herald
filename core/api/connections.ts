// Dashboard API: Scenes and their connections: Feishu/QQ/WeChat/GitLab configuration, the dashboard sign-in app, WeChat QR login, QQ binding, Feishu user authorization.
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {db, credential, saveCredential, getSetting, setSetting, event, now, getSpace, nextSpacePosition, type Connector} from '../store.ts';
import {spaceInit} from '../tasks/scheduler.ts';
import {restartConnectors} from '../conversation/connectors.ts';
import {allChannels, channelOf} from '../channel.ts';
import {profile} from '../profile.mjs';
import {isSupervisor} from '../access/index.ts';

import type {FastifyInstance} from 'fastify';
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

export function connectionsRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------------------------

/** A new company scene with its chat platform. */
app.post('/api/spaces', async (req) => {
 const p = z.object({name: z.string().trim().min(1).max(60), platform: z.string()}).parse(req.body);
 if (!allChannels().some(c => c.scenes.primary && c.id === p.platform)) throw fail('没有这个平台', 400);
 const id = 'co-' + randomUUID().slice(0, 8);
 db.prepare('INSERT INTO spaces(id,name,kind,created,platform,position) VALUES(?,?,?,?,?,?)')
  .run(id, p.name, 'company', now(), p.platform, nextSpacePosition());
 await spaceInit(id);
 event('space', `已创建公司场景：${p.name}`, id);
 return {id};
});

// ---------------------------------------------------------------------------------------------
// Connector configuration (feishu, qq, gitlab; feishu_login = dashboard sign-in app, private scene only). Claude: /api/execution/claude/*.
// ---------------------------------------------------------------------------------------------

// Connection kinds: every channel's bot (channels/<id>/channel.ts config), GitLab, and the dashboard sign-in app.
const CORE_KINDS: Record<string, {label: string, secrets: string[]}> = {gitlab: {label: 'GitLab', secrets: ['token']}, feishu_login: {label: '飞书登录应用', secrets: ['appSecret']}};
type ConfigKind = string;
const known = (kind: string) => !!channelOf(kind) || !!CORE_KINDS[kind];
const LABEL = (kind: string) => channelOf(kind)?.appName || CORE_KINDS[kind]?.label || kind;
/** Fields that are write-only: stored, never returned. */
const SECRETS = (kind: string) => channelOf(kind)?.config.secrets || CORE_KINDS[kind]?.secrets || [];

/** Validates that the scene exists and has this connector; returns the scene id and kind. */
function configTarget(req: any): {space: string, kind: ConfigKind, name: string} {
 const space = getSpace(req.params.space);
 if (!space) throw fail('场景不存在', 404);
 const kind = req.params.kind;
 if (!known(kind)) throw fail('连接类型不存在', 404);
 if (kind === 'feishu_login') { if (space.id !== 'private') throw fail('飞书登录应用只在私人场景配置', 400); return {space: space.id, kind, name: space.name}; }
 if (!space.connectors.includes(kind)) throw fail(`「${space.name}」没有${LABEL(kind)}连接`, 400);
 return {space: space.id, kind, name: space.name};
}

// How this app gets group messages and which recommended scopes it still lacks, with a link that requests them all.

app.get('/api/config/:space/:kind', async (req: any) => {
 const {space, kind} = configTarget(req);
 const c = credential(space, kind);
 const gitlabHost = String(profile.gitlab.host || '');
 const extra = kind === 'feishu_login' ? {callbackUrl: String(getSetting('publicUrl', profile.publicUrl)).replace(/\/+$/, '') + '/api/auth/feishu/callback'}
  : kind === 'gitlab' && !c ? {defaults: {baseUrl: !gitlabHost || /^https?:\/\//.test(gitlabHost) ? gitlabHost : 'https://' + gitlabHost, proxy: profile.network.intranetProxy || ''}} : {};
 if (!c) return {configured: false, ...extra};
 // Secrets are write-only; supervisor is derived from settings; the two group-mode fields are retired constants.
 const hidden = [...SECRETS(kind), 'supervisor', 'globalGroupMode', 'groupDisclosure', 'ownerOpenId'];
 const safe = Object.fromEntries(Object.entries(c).filter(([k]) => !hidden.includes(k)));
 return {
  ...safe,
  configured: true,
  updated: (db.prepare('SELECT updated FROM credentials WHERE space_id=? AND kind=?').get(space, kind) as any)?.updated,
  saved: SECRETS(kind).filter(k => !!c[k]),
  ...(channelOf(kind)?.config.save === 'bot' ? {supervisor: isSupervisor(space, kind, c.appId)} : {}),
  ...(await channelOf(kind)?.configView?.(space, c, req.query?.refresh === '1') || {}),
  ...extra,
 };
});

// Every field is optional on update: a missing field keeps its saved value (an empty secret also keeps the saved one).
const platformSchema = z.object({
 appId: z.string().trim().min(1).max(100).optional(),
 appSecret: z.string().max(1000).optional(),
 ownerId: z.string().trim().max(200).optional(),
 privateChatId: z.string().trim().max(200).optional(),
 listenChats: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
 supervisor: z.boolean().optional(),
 enabled: z.boolean().optional(),
});
const gitlabSchema = z.object({
 baseUrl: z.string().url().optional(),
 token: z.string().max(500).optional(),
 proxy: z.string().max(300).regex(/^(|(https?|socks5h?):\/\/[^\s]+)$/).optional(),
 enabled: z.boolean().optional(),
});
/** Merges the update into the saved value: undefined and empty-string secrets keep what was there. */
function merge(old: any, update: any, secrets: string[]) {
 const out = {...old};
 for (const [k, v] of Object.entries(update)) {
  if (v === undefined || (secrets.includes(k) && v === '')) continue;
  out[k] = v;
 }
 return out;
}

app.put('/api/config/:space/:kind', async (req: any, reply) => {
 const {space, kind} = configTarget(req);
 const old = credential(space, kind) || {};

 if (kind === 'gitlab') {
  const body = merge({proxy: '', enabled: false}, merge(old, gitlabSchema.parse(req.body), SECRETS('gitlab')), []);
  if (!body.baseUrl) return reply.code(400).send({error: '请填写 GitLab 地址'});
  if (!body.token) return reply.code(400).send({error: '请填写个人访问令牌'});
  saveCredential(space, kind, body);
  event('config', 'GitLab 配置已保存', space);
  return {ok: true};
 }

 // A channel with its own rules (e.g. WeChat: the token comes from the QR login).
 const ch = channelOf(kind);
 if (ch && ch.config.save !== 'bot') {
  saveCredential(space, kind, ch.config.save(old, req.body));
  event('config', `${ch.label}连接设置已保存`, space);
  await restartConnectors(space, kind);
  return {ok: true};
 }

 if (kind === 'feishu_login') {
  const p = z.object({appId: z.string().trim().min(1).max(100).optional(), appSecret: z.string().max(1000).optional()}).strict().parse(req.body);
  const body = merge(old, p, SECRETS('feishu_login'));
  if (!body.appId) return reply.code(400).send({error: '请填写 App ID'});
  if (old.appId && body.appId !== old.appId && !p.appSecret) return reply.code(400).send({error: '更换应用时请同时填写新的 App Secret'});
  if (!body.appSecret) return reply.code(400).send({error: '请填写 App Secret'});
  // open_id is per app: a binding made through another app can never match, so it goes with the old app.
  if (old.appId && body.appId !== old.appId) { delete body.ownerOpenId; delete body.ownerName; }
  saveCredential(space, kind, body);
  event('config', '飞书登录应用已保存', space);
  return {ok: true};
 }

 // A channel's bot (the shared bot form: Feishu, QQ, …).
 const p = platformSchema.parse(req.body);
 const wasSupervisor = !!old.appId && isSupervisor(space, kind, old.appId);
 const {supervisor: requested, ...update} = p;
 const body = merge({ownerId: '', privateChatId: '', listenChats: [], enabled: false}, merge(old, update, SECRETS(kind)), []);
 delete body.supervisor;
 if (!body.appId) return reply.code(400).send({error: '请填写 App ID'});
 if (old.appId && body.appId !== old.appId && !p.appSecret) return reply.code(400).send({error: '更换应用时请同时填写新的 App Secret'});
 if (!body.appSecret) return reply.code(400).send({error: '请填写 App Secret'});
 const supervisor = requested ?? wasSupervisor;
 if (supervisor && !body.privateChatId) return reply.code(400).send({error: '设为全局入口时，需要本人私聊会话 ID'});

 saveCredential(space, kind, body);
 if (supervisor) setSetting('supervisor', {spaceId: space, kind, appId: body.appId});
 else if (wasSupervisor) setSetting('supervisor', null);
 event('config', `${LABEL(kind)}机器人配置已保存`, space);
 await restartConnectors(space, kind);
 return {ok: true};
});

app.delete('/api/config/:space/:kind', async (req: any) => {
 const {space, kind} = configTarget(req);
 const old = credential(space, kind);
 // A bot's Feishu CLI login and pending user authorization belong to that app and go with it.
 const kinds = [kind, ...(channelOf(kind)?.config.linked || [])];
 for (const k of kinds) db.prepare('DELETE FROM credentials WHERE space_id=? AND kind=?').run(space, k);
 if (channelOf(kind)) {
  if (old?.appId && isSupervisor(space, kind, old.appId)) setSetting('supervisor', null);
  const live = getSetting('connections', {}) || {};
  delete live[`${space}:${kind}`];
  setSetting('connections', live);
  await restartConnectors(space, kind);
 }
 event('config', `${LABEL(kind)}凭据已撤销`, space);
 return {ok: true};
});

/** A scene id from the URL that must have the given connector. */
}

/** The scene in the request, which must have this connector (channels' own routes use it too). */
export function sceneWith(req: any, connector: Connector) {
 const space = getSpace(req.params.space);
 if (!space) throw fail('场景不存在', 404);
 if (!space.connectors.includes(connector)) throw fail(`「${space.name}」没有${channelOf(connector)?.appName || connector}连接`, 400);
 return space.id;
}
