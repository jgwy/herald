// Dashboard API: Preferences and collaboration settings; a manual chat poll.
import {z} from 'zod';
import {getSetting, setSetting, event} from '../store.ts';
import {pollNow} from '../conversation/connectors.ts';
import {collabState, saveCollabSettings} from '../conversation/collab.ts';

import type {FastifyInstance} from 'fastify';

export function collabRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Preferences, collaboration settings
// ---------------------------------------------------------------------------------------------

app.put('/api/preferences', async (req) => {
 const p = z.object({briefTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)}).parse(req.body);
 setSetting('preferences', {...getSetting('preferences', {}), ...p});
 event('config', '运行偏好已更新');
 return {ok: true};
});

app.get('/api/collab', async () => collabState());

app.put('/api/collab/settings', async (req) => {
 const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
 const p = z.object({
  pollSeconds: z.number().int().min(30).max(1800),
  maxParallel: z.number().int().min(1).max(6),
  botRepliesPerHour: z.number().int().min(0).max(60),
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

app.post('/api/collab/poll', async () => {
 await pollNow();
 return {ok: true};
});

}
