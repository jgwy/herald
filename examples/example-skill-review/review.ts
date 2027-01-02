import {randomUUID} from 'node:crypto';
import {
 db, now, type Actor, requireRole, writableSpaces, actorForUserId, activeSkillActor as current,
 skillDestinations as destinations, managedSkillSpaces as managedSpaces,
 listPersonalSkills, readPersonalSkill, savePersonalSkill, removePersonalSkill, publishSpaceSkill, spaceSkillExists,
} from '@herald/sdk';

function fail(statusCode:number, message:string): never {
 throw Object.assign(new Error(message), {statusCode});
}

function reviewerSpaces(userId: string) {
 const actor = actorForUserId(userId);
 if (!actor) return new Set<string>();
 try {
  requireRole({actor}, ['owner', 'admin', 'member']);
  return managedSpaces(actor, new Set(writableSpaces(actor)));
 } catch {
  return new Set<string>();
 }
}

/** Only writable team spaces and reviewers eligible in that space, excluding the author. */
function targets(actor: Actor) {
 const user = current(actor);
 const spaces = destinations(user);
 if (!spaces.length) return [];
 const candidates = db.prepare(`SELECT DISTINCT u.id,u.display_name AS name FROM users u
  LEFT JOIN space_members m ON m.user_id=u.id AND m.role='admin'
  WHERE u.status='active' AND u.id<>? AND (u.role IN ('owner','admin') OR (u.role='member' AND m.user_id IS NOT NULL))
  ORDER BY u.display_name,u.id`).all(user.userId) as {id: string, name: string}[];
 const available = candidates.map(person => ({person, spaces: reviewerSpaces(person.id)}));
 return spaces.map(space => ({
  ...space, reviewers: available.filter(r => r.spaces.has(space.id)).map(r => r.person),
 }));
}

export interface TeamSkillProposal {
 id: string;
 skillId: string;
 authorId: string;
 authorName: string;
 reviewerId: string;
 reviewerName: string;
 spaceId: string;
 spaceName: string;
 status: 'pending' | 'published' | 'rejected' | 'withdrawn';
 created: string;
 decided: string | null;
 note: string;
}

const fields = `p.id,p.skill_id AS skillId,p.author_id AS authorId,p.reviewer_id AS reviewerId,
 p.space_id AS spaceId,s.name AS spaceName,p.status,p.created,p.decided,p.note,
 COALESCE(a.display_name,p.author_id) AS authorName, COALESCE(r.display_name,p.reviewer_id) AS reviewerName`;
const from = `FROM private_skill_proposals p JOIN spaces s ON s.id=p.space_id
 LEFT JOIN users a ON a.id=p.author_id LEFT JOIN users r ON r.id=p.reviewer_id
 WHERE (p.author_id=? OR p.reviewer_id=?)`;

function visibleTo(actor: Actor) {
 const spaces = new Set(destinations(actor).map(s => s.id));
 const managed = managedSpaces(actor, spaces);
 return (p: TeamSkillProposal) => (p.authorId === actor.userId ? spaces : managed).has(p.spaceId);
}

function listProposals(actor: Actor) {
 const user = current(actor);
 const rows = db.prepare(`SELECT ${fields} ${from} ORDER BY p.status='pending' DESC,p.created DESC`)
  .all(user.userId, user.userId) as unknown as TeamSkillProposal[];
 return rows.filter(visibleTo(user));
}

function readProposal(actor: Actor, id: string) {
 const user = current(actor);
 const proposal = db.prepare(`SELECT ${fields},p.content ${from} AND p.id=?`)
  .get(user.userId, user.userId, id) as (TeamSkillProposal & {content: string}) | undefined;
 if (!proposal || !visibleTo(user)(proposal)) fail(404, '未找到提案');
 return proposal;
}

/** Submit the exact personal revision. Later personal edits never change the proposal. */
function propose(actor: Actor, skillId: string, revision: string, spaceId: string, reviewerId: string) {
 const user = current(actor);
 if (!destinations(user).some(s => s.id === spaceId)) fail(403, '请选择可写的团队空间');
 if (!reviewerId || user.userId === reviewerId || !db.prepare("SELECT 1 FROM users WHERE id=? AND status='active'").get(reviewerId)
  || !reviewerSpaces(reviewerId).has(spaceId)) fail(403, '请选择另一位有权审核的管理员');
 const skill = readPersonalSkill(user, skillId);
 if (revision !== skill.revision) fail(409, '技能已更改，请刷新后再试');
 if (spaceSkillExists(user,spaceId,skillId)) fail(409,'该空间已有同名技能，请更换标识');
 const id = randomUUID();
 const result = db.prepare(`INSERT INTO private_skill_proposals(id,skill_id,space_id,author_id,reviewer_id,content,status,created)
  VALUES(?,?,?,?,?,?,'pending',?) ON CONFLICT DO NOTHING`).run(id, skillId, spaceId, user.userId, reviewerId, skill.content, now());
 if (!result.changes) fail(409, '已有待审核提案，可先撤回再提交');
 return {id};
}

/** Only the author may withdraw. Only the assigned reviewer may publish or reject. */
function decide(actor: Actor, id: string, action: 'publish' | 'reject' | 'withdraw', note = '') {
 if (!['publish', 'reject', 'withdraw'].includes(action) || typeof note !== 'string' || note.length > 500) fail(400, '无效的审核操作或意见');
 db.exec('BEGIN IMMEDIATE');
 try {
  const p = readProposal(actor, id);
  if (p.status !== 'pending') fail(409, '此提案已处理');
  if (actor.userId !== (action === 'withdraw' ? p.authorId : p.reviewerId)) fail(403, '无权执行此操作');
  const status = action === 'withdraw' ? 'withdrawn' : action === 'reject' ? 'rejected' : 'published';
  db.prepare('UPDATE private_skill_proposals SET status=?,decided=?,note=? WHERE id=?').run(status, now(), note.trim(), id);
  if (action === 'publish') {
   const author = actorForUserId(p.authorId);
   if (!author || !destinations(current(author)).some(s => s.id === p.spaceId)) fail(403, '提交人已失去该空间的写入权限');
   publishSpaceSkill(actor,p.spaceId,p.skillId,p.content);
  }
  db.exec('COMMIT');
  return {id, status};
 } catch (error) {
  db.exec('ROLLBACK');
  throw error;
 }
}

export const teamSkills = {
 listPersonalSkills, readPersonalSkill, savePersonalSkill, removePersonalSkill,
 targets, listProposals, readProposal, propose, decide,
};
