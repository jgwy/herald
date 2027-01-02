// Dashboard API: Knowledge pages edited from the dashboard (same path as Herald's own writes).
import {z} from 'zod';
import {db} from '../store.ts';
import {kbWrite} from '../knowledge/kb.ts';
import {requireSpaceAccess} from '../auth/guard.ts';
import {t} from '../i18n/server.ts';

import type {FastifyInstance} from 'fastify';
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

// ---------------------------------------------------------------------------------------------
// Knowledge documents (pages of the on-disk library; the dashboard edits them through the same path as Herald)
// ---------------------------------------------------------------------------------------------

export function saveDocument(p: any, id?: string) {
 const old: any = id ? db.prepare('SELECT space_id FROM documents WHERE id=?').get(id) : null;
 const r = kbWrite({scope: old?.space_id || p.spaceId || p.space_id, id: old ? id : undefined, path: p.path, title: p.title,
  summary: p.summary, tags: p.tags, body: p.body, source: p.source}, '看板');
 return {id: r.id, version: r.version, path: r.path};
}

const docSchema = z.object({
 spaceId: z.string(),
 title: z.string().trim().min(1).max(150),
 body: z.string().max(200000),
 source: z.string().max(2000).default(() => t('Dashboard', '看板')),
 summary: z.string().max(500).optional(),
 tags: z.union([z.string().max(500), z.array(z.string().max(60)).max(30)]).optional(),
});

export function documentsRoutes(app: FastifyInstance) {
app.get('/api/documents/:id', async (req: any, reply) => {
 const d: any = db.prepare('SELECT * FROM documents WHERE id=?').get(req.params.id);
 if (!d) return reply.code(404).send({error: '资料不存在'});
 requireSpaceAccess(req, d.space_id, 'read');
 return d;
});

app.get('/api/documents/:id/history', async (req: any, reply) => {
 const d: any = db.prepare('SELECT space_id FROM documents WHERE id=?').get(req.params.id);
 if (!d) return reply.code(404).send({error: '资料不存在'});
 requireSpaceAccess(req, d.space_id, 'read');
 return db.prepare('SELECT * FROM document_versions WHERE id=? ORDER BY version DESC LIMIT 50').all(req.params.id);
});

app.post('/api/documents', async (req) => {
 const p = docSchema.parse(req.body);
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(p.spaceId)) throw fail('场景不存在', 400);
 requireSpaceAccess(req, p.spaceId, 'write');
 return saveDocument(p);
});

app.put('/api/documents/:id', async (req: any, reply) => {
 const old: any = db.prepare('SELECT space_id FROM documents WHERE id=?').get(req.params.id);
 if (!old) return reply.code(404).send({error: '资料不存在'});
 const p = docSchema.parse(req.body);
 requireSpaceAccess(req, old.space_id, 'write');
 if (p.spaceId && p.spaceId !== old.space_id) requireSpaceAccess(req, p.spaceId, 'write');
 return saveDocument(p, req.params.id);
});

app.post('/api/documents/:id/rollback/:version', async (req: any, reply) => {
 const old: any = db.prepare('SELECT space_id FROM documents WHERE id=?').get(req.params.id);
 if (!old) return reply.code(404).send({error: '资料不存在'});
 requireSpaceAccess(req, old.space_id, 'write');
 const v: any = db.prepare('SELECT * FROM document_versions WHERE id=? AND version=?').get(req.params.id, Number(req.params.version));
 if (!v) return reply.code(404).send({error: '版本不存在'});
 return saveDocument(v, req.params.id);
});

}
