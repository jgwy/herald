// Dashboard API: Preferences and collaboration settings; a manual chat poll.
import {z} from 'zod';
import {t} from '../i18n/context.ts';
import {db, getSetting, setSetting, event} from '../store.ts';
import {pollNow} from '../conversation/connectors.ts';
import {collabState, dismissCollabCall, saveCollabSettings} from '../conversation/collab.ts';

import {requireRole, readableSpaces, writableSpaces, type Actor} from '../auth/guard.ts';
import type {FastifyInstance} from 'fastify';

function allSpacesCovered(allowed: Set<string>): boolean {
 return !(db.prepare('SELECT id FROM spaces').all() as {id: string}[]).some(s => !allowed.has(String(s.id)));
}

function requireCollabAccess(req: unknown, reply: any, level: 'read' | 'write'): {actor: Actor; allowed: Set<string>} | null {
 const actor = requireRole(req, ['owner', 'admin']);
 const allowed = new Set(level === 'write' ? writableSpaces(actor) : readableSpaces(actor));
 if (!allSpacesCovered(allowed)) {
  reply.code(403).send({error: '群协作需要完整的空间权限'});
  return null;
 }
 return {actor, allowed};
}

export function collabRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Preferences, collaboration settings
// ---------------------------------------------------------------------------------------------

app.put('/api/preferences', async (req) => {
 const actor = requireRole(req, ['owner', 'admin']);
 const p = z.object({
  briefTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  dashboardCompleteNotice: z.boolean().optional(),
 }).refine(v => v.briefTime !== undefined || v.dashboardCompleteNotice !== undefined, t('Include at least one preference.','至少提供一项偏好设置')).parse(req.body);
 if (p.dashboardCompleteNotice !== undefined && !actor.isOwner) {
  throw Object.assign(new Error(t('Only the owner can change task completion messages.','只有所有者可以修改任务完成私聊提醒。')), {statusCode: 403});
 }
 setSetting('preferences', {...getSetting('preferences', {}), ...p});
 event('config', '运行偏好已更新');
 return {ok: true};
});

app.get('/api/collab', async (req, reply) => {
 const access = requireCollabAccess(req, reply, 'read');
 if (!access) return;
 return {
  ...collabState(access.actor.isOwner),
  canWrite: allSpacesCovered(new Set(writableSpaces(access.actor))),
 };
});

app.put('/api/collab/settings', async (req, reply) => {
 if (!requireCollabAccess(req, reply, 'write')) return;
 const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
 const p = z.object({
  pollSeconds: z.number().int().min(30).max(1800),
  maxParallel: z.number().int().min(1).max(6),
  botRepliesPerHour: z.number().int().min(0).max(500),
  chatBotBudgets: z.record(z.string().trim().min(1).max(120), z.number().int().min(0).max(500))
   .refine(m => Object.keys(m).length <= 200, 'chatBotBudgets 最多配置 200 个群'),
  ignoredSenders: z.array(z.string().trim().min(1).max(120)).max(200),
  contextMessages: z.number().int().min(5).max(80),
  rotateTokens: z.number().int().min(40000).max(900000),
  ackEmoji: z.string().regex(/^[A-Za-z_]{2,40}$/),
  okEmoji: z.string().regex(/^[A-Za-z_]{2,40}$/),
  socialEmoji: z.string().regex(/^[A-Za-z_]{2,40}$/),
  qaEffort: effort,
  workEffort: effort,
  maxOutputTokens: z.number().int().min(1000).max(32000),
  compactMinutes: z.number().int().min(0).max(58),
  compactMinTokens: z.number().int().min(5000).max(500000),
  episodeMinutes: z.number().int().min(1).max(1440),
  aliases: z.array(z.string().min(1).max(40)).max(20),
  implicitReplies: z.boolean(),
  ambientMinutes: z.number().int().min(0).max(240),
  ambientDailyMax: z.number().int().min(0).max(200),
 }).partial().parse(req.body);
 saveCollabSettings(p);
 return {ok: true};
});

app.post('/api/collab/poll', async (req, reply) => {
 if (!requireCollabAccess(req, reply, 'write')) return;
 await pollNow();
 return {ok: true};
});

app.post('/api/collab/calls/:id/dismiss', async (req: any, reply) => {
 const access = requireCollabAccess(req, reply, 'write');
 if (!access) return;
 const {actor, allowed} = access;
 const id = String(req.params?.id || '').trim();
 const dismissed = id ? dismissCollabCall(id, actor.isOwner, allowed) : null;
 if (!dismissed) return reply.code(404).send({error: '未找到待处理的呼叫记录'});
 event('collab', `${actor.userId} 已将未接单呼叫 ${id.slice(0, 8)} 标记为已处理`, dismissed.spaceId);
 return {ok: true};
});

}
