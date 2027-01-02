// Dashboard API: Tasks from the dashboard, their detail, timeline and actions; answers to questions; usage by scene.
import {usageByScene} from './usage-scenes.ts';
import {recordAnswer} from '../broker/inbox.ts';
import {z} from 'zod';
import {db, event} from '../store.ts';
import {CONTROL_FROM,controlTask} from '../tasks/fsm.ts';
import {submitWebTask} from '../team/tasks.ts';
import {stopTask, spaceInit} from '../tasks/scheduler.ts';
import {requireRole, requireSpaceAccess, requireTaskAccess} from '../auth/guard.ts';
import {approveRequest} from '../conversation/owner-commands.ts';
import {systemMessage} from '../i18n/errors.ts';

import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify';

export function tasksRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Tasks and questions
// ---------------------------------------------------------------------------------------------

app.post('/api/tasks', async (req) => {
 const actor = requireRole(req, ['owner', 'admin', 'member']);
 return submitWebTask(actor,req.body);
});

/** Full task record (prompt and untruncated result) with its questions. */

// Token use by scenario for the 用量 page (pie, per-day stacks, top chats and tasks).
app.get('/api/usage/scenes', async (req: any) => {
 const actor = requireRole(req, ['owner', 'admin']);
 return usageByScene(Math.min(90, Math.max(1, Number(req.query?.days) || 30)),
  String(req.query?.executors || '').split(',').map((x: string) => x.trim()).filter((x: string) => /^[a-z0-9-]{1,32}$/.test(x)), actor);
});

app.get('/api/tasks/:id', async (req: any, reply) => {
 const t: any = db.prepare(`SELECT id,space_id,title,prompt,status,mode,executor,result,error,created,updated,approved,next_wake,attempts,
  origin,taint,session_key,usage FROM tasks WHERE id=?`).get(req.params.id);
 if (!t) return reply.code(404).send({error: '任务不存在'});
 const actor = requireTaskAccess(req, t);
 return {...t, error: t.error && systemMessage(t.error), questions: actor.isOwner ? db.prepare('SELECT * FROM questions WHERE task_id=? ORDER BY created').all(t.id) : []};
});

app.get('/api/tasks/:id/timeline', async (req: any, reply) => {
 const id = req.params.id;
 const t: any = db.prepare('SELECT id,space_id,origin FROM tasks WHERE id=?').get(id);
 if (!t) return reply.code(404).send({error: '任务不存在'});
 const actor = requireTaskAccess(req, t);
 // Tool transcripts and private replies may contain owner-directed questions and answers.
 if (!actor.isOwner) return {checkpoints: [], outbox: [], operations: []};
 return {
  checkpoints: db.prepare('SELECT id,executor,kind,substr(text,1,1200) text,created FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 120').all(id),
  outbox: db.prepare('SELECT id,kind,status,error,substr(body,1,600) body,created,sent FROM outbox WHERE task_id=? ORDER BY created LIMIT 200').all(id)
   .map(row => ({...row, error: row.error && systemMessage(String(row.error))})),
  operations: db.prepare('SELECT id,tool,status,created FROM operations WHERE task_id=? ORDER BY created LIMIT 200').all(id),
 };
});

app.post<{Params:{id:string,action:string}}>('/api/tasks/:id/:action', async (req,reply)=>
 taskAction(req,reply,req.params.id,req.params.action));

app.post('/api/questions/:id/answer', async (req: any, reply) => {
 requireRole(req, ['owner']);
 const p = z.object({answer: z.string().trim().min(1).max(10000)}).parse(req.body);
 const q: any = db.prepare('SELECT * FROM questions WHERE id=?').get(req.params.id);
 if (!q) return reply.code(404).send({error: '问题不存在'});
 const qt: any = db.prepare('SELECT id,space_id,origin FROM tasks WHERE id=?').get(q.task_id);
 if (!qt) return reply.code(404).send({error: '任务不存在'});
 requireTaskAccess(req, qt, 'write');
 recordAnswer(q, p.answer);
 return {ok: true};
});

}

const ACTIONS:Record<string,string>={pause:'已暂停',cancel:'已取消',approve:'已批准',resume:'继续执行'};

export async function taskAction(req:FastifyRequest,reply:FastifyReply,id:string,action:string) {
 if (!Object.hasOwn(ACTIONS, action)) return reply.code(400).send({error: '未知操作'});
 const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 if (!t) return reply.code(404).send({error: '任务不存在'});
 requireTaskAccess(req, t, 'write');
 const owner = action === 'approve' ? requireRole(req, ['owner']) : null;
 if (action === 'resume' && (!t.approved || t.status === 'awaiting_approval')) {
  return reply.code(403).send({error: '任务需要本人先批准'});
 }
 if (!CONTROL_FROM[action].includes(t.status)) return reply.code(409).send({error: '当前状态不能执行此操作'});
 if (owner) approveRequest(id, owner.userId);
 else if (!controlTask(t,action as 'pause'|'cancel'|'resume')) return reply.code(409).send({error: '当前状态不能执行此操作'});
 if (action==='pause'||action==='cancel') await stopTask(id);
 else await spaceInit(t.space_id);
 event('task', `任务${ACTIONS[action]}`, t.space_id, id);
 return {ok: true};
}
