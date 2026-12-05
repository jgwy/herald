// Dashboard API: Tasks from the dashboard, their detail, timeline and actions; answers to questions; usage by scene.
import {usageByScene} from './usage-scenes.ts';
import {z} from 'zod';
import {db, event, now} from '../store.ts';
import {stopTask, taskCreate, spaceInit} from '../tasks/scheduler.ts';

import type {FastifyInstance} from 'fastify';
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

export function tasksRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Tasks and questions
// ---------------------------------------------------------------------------------------------

app.post('/api/tasks', async (req) => {
 const p = z.object({
  spaceId: z.string(),
  title: z.string().trim().min(1).max(150),
  prompt: z.string().min(1).max(60000),
  mode: z.enum(['work', 'qa']).default('work'),
 }).parse(req.body);
 if (!db.prepare("SELECT id FROM spaces WHERE id=? AND kind!='shared'").get(p.spaceId)) throw fail('请选择可执行的场景', 400);
 return {id: await taskCreate(p.spaceId, p.title, p.prompt, p.mode, {platform: 'dashboard'}, true)};
});

/** Full task record (prompt and untruncated result) with its questions. */

// Token use by scenario for the 用量 page (pie, per-day stacks, top chats and tasks).
app.get('/api/usage/scenes', async (req: any) => usageByScene(Math.min(90, Math.max(1, Number(req.query?.days) || 30)),
 String(req.query?.executors || '').split(',').map((x: string) => x.trim()).filter((x: string) => /^[a-z0-9-]{1,32}$/.test(x))));

app.get('/api/tasks/:id', async (req: any, reply) => {
 const t: any = db.prepare(`SELECT id,space_id,title,prompt,status,mode,executor,result,error,created,updated,approved,next_wake,attempts,
  origin,taint,session_key,usage FROM tasks WHERE id=?`).get(req.params.id);
 if (!t) return reply.code(404).send({error: '任务不存在'});
 return {...t, questions: db.prepare('SELECT * FROM questions WHERE task_id=? ORDER BY created').all(t.id)};
});

app.get('/api/tasks/:id/timeline', async (req: any) => {
 const id = req.params.id;
 return {
  checkpoints: db.prepare('SELECT id,executor,kind,substr(text,1,1200) text,created FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 120').all(id),
  outbox: db.prepare('SELECT id,kind,status,error,substr(body,1,600) body,created,sent FROM outbox WHERE task_id=? ORDER BY created LIMIT 200').all(id),
  operations: db.prepare('SELECT id,tool,status,created FROM operations WHERE task_id=? ORDER BY created LIMIT 200').all(id),
 };
});

const ACTIONS: Record<string, {from: string[], label: string}> = {
 pause: {from: ['queued', 'scheduled', 'running', 'blocked', 'awaiting_approval'], label: '已暂停'},
 cancel: {from: ['queued', 'scheduled', 'running', 'blocked', 'awaiting_approval', 'paused'], label: '已取消'},
 approve: {from: ['awaiting_approval', 'blocked', 'paused'], label: '已批准'},
 resume: {from: ['awaiting_approval', 'blocked', 'paused'], label: '继续执行'},
};

app.post('/api/tasks/:id/:action', async (req: any, reply) => {
 const {id, action} = req.params;
 const rule = ACTIONS[action];
 if (!rule) return reply.code(400).send({error: '未知操作'});
 const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 if (!t) return reply.code(404).send({error: '任务不存在'});
 if (!rule.from.includes(t.status)) return reply.code(409).send({error: '当前状态不能执行此操作'});
 if (action === 'pause' || action === 'cancel') {
  db.prepare('UPDATE tasks SET status=?,updated=? WHERE id=?').run(action === 'pause' ? 'paused' : 'cancelled', now(), id);
  await stopTask(id);
 } else {
  // Approving a waiting request on the dashboard is his approval of it (ownerApproved, see core/container/egress.ts).
  const own = t.status === 'awaiting_approval' ? ",origin=json_set(origin,'$.ownerApproved',json('true'))" : '';
  db.prepare(`UPDATE tasks SET status='queued',approved=?,error=''${own},updated=? WHERE id=?`).run(now(), now(), id);
  await spaceInit(t.space_id);
 }
 event('task', `任务${rule.label}`, t.space_id, id);
 return {ok: true};
});

app.post('/api/questions/:id/answer', async (req: any, reply) => {
 const p = z.object({answer: z.string().trim().min(1).max(10000)}).parse(req.body);
 const q: any = db.prepare('SELECT * FROM questions WHERE id=?').get(req.params.id);
 if (!q) return reply.code(404).send({error: '问题不存在'});
 if (q.answer !== null) return reply.code(409).send({error: '这个问题已经回复过了'});
 db.prepare('UPDATE questions SET answer=? WHERE id=?').run(p.answer, q.id);
 event('answer', '已回复任务问题', null, q.task_id);
 return {ok: true};
});

}
