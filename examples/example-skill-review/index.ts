import {defineExtension, defineService, requireRole, z, type HeraldExtension} from '@herald/sdk';
import {teamSkills} from './review.ts';

const actor = (req: unknown) => requireRole(req, ['owner','admin','member']);
const revision = z.string().length(64);
const item = z.strictObject({id: z.string().min(1).max(64)});

const routes: NonNullable<HeraldExtension['routes']> = app => {
 app.get('/api/team-skills', async req => {
  const user = actor(req);
  return {
   userId: user.userId,
   skills: teamSkills.listPersonalSkills(user),
   targets: teamSkills.targets(user),
   proposals: teamSkills.listProposals(user),
  };
 });
 app.get('/api/team-skills/personal/:id', async req =>
  teamSkills.readPersonalSkill(actor(req), item.parse(req.params).id));
 app.put('/api/team-skills/personal/:id', async req => {
  const user = actor(req);
  const body = z.strictObject({content: z.string(), revision: revision.nullable()}).parse(req.body);
  return teamSkills.savePersonalSkill(user, item.parse(req.params).id, body.content, body.revision);
 });
 app.delete('/api/team-skills/personal/:id', async req => {
  const user = actor(req);
  const body = z.strictObject({revision}).parse(req.body);
  return teamSkills.removePersonalSkill(user, item.parse(req.params).id, body.revision);
 });
 app.post('/api/team-skills/proposals', async req => {
  const user = actor(req);
  const body = z.strictObject({
   skillId: z.string(), revision, spaceId: z.string().min(1), reviewerId: z.string().min(1),
  }).parse(req.body);
  return teamSkills.propose(user, body.skillId, body.revision, body.spaceId, body.reviewerId);
 });
 app.get('/api/team-skills/proposals/:id', async req =>
  teamSkills.readProposal(actor(req), item.parse(req.params).id));
 app.post('/api/team-skills/proposals/:id', async req => {
  const user = actor(req);
  const body = z.strictObject({action: z.enum(['publish', 'reject', 'withdraw']), note: z.string().max(500).optional()}).parse(req.body);
  return teamSkills.decide(user, item.parse(req.params).id, body.action, body.note);
 });
};

export default defineExtension({
 optIn: true,
 services: {review: defineService('1.0.0', teamSkills)},
 stateForActor: actor => ({available: actor.role !== 'guest'}),
 migrations: [{version:1, name:'review snapshots', up(db) { db.exec(`
CREATE TABLE IF NOT EXISTS private_skill_proposals(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, skill_id TEXT NOT NULL,
 author_id TEXT NOT NULL, reviewer_id TEXT NOT NULL CHECK(reviewer_id <> author_id), content TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','published','rejected','withdrawn')),
 created TEXT NOT NULL, decided TEXT, note TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS open_skill_proposal ON private_skill_proposals(author_id,space_id,skill_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS skill_inbox ON private_skill_proposals(reviewer_id,status);
CREATE INDEX IF NOT EXISTS skill_outbox ON private_skill_proposals(author_id,status);
`); }}],
 routes,
});
