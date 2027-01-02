// Account-scoped skill storage and workspace publication.
import {lstatSync, readdirSync, rmdirSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {refreshActor} from '../auth/actor.ts';
import {type Actor, requireRole, writableSpaces} from '../auth/guard.ts';
import {db, hash} from '../store.ts';
import {parseSkill, readSkillFile, skillRoot, validSkillId, writeSkillFile} from './skill-files.ts';
import {staticSkillConflict} from './skills.ts';

function fail(statusCode: number, message: string): never {
 throw Object.assign(new Error(message), {statusCode});
}

// An extension can hold an actor past a role change or deliberately narrow its space list.
export function activeSkillActor(actor: Actor): Actor {
 const live = refreshActor(actor);
 return requireRole({actor: live}, ['owner', 'admin', 'member']);
}

function directory(kind: 'users' | 'spaces', key: string, id: string) {
 if (!validSkillId(id)) fail(400, '技能标识限 1–64 个小写字母、数字或连字符，首字符不能是连字符');
 const dir = join(skillRoot(kind, key), id);
 const stat = lstatSync(dir, {throwIfNoEntry: false});
 if (stat && !stat.isDirectory()) fail(409, '技能目录冲突，请更换标识');
 return dir;
}

function snapshot(id: string, content: string) {
 const {description} = parseSkill(id, content);
 return {id, description, revision: hash(content), content};
}

function checkRevision(expected: string | null, actual: string | null) {
 if (expected !== actual) fail(409, '技能已更改，请刷新后再试');
}

function checkName(id: string) {
 if (staticSkillConflict(id)) fail(409, '系统技能已使用该标识，请更换标识');
}

function existingSkill(dir: string) {
 const file = lstatSync(join(dir, 'SKILL.md'), {throwIfNoEntry: false});
 if (!file) fail(404, '个人技能不存在');
 if (!file.isFile() || file.nlink !== 1) fail(409, '技能文件无效');
 return readSkillFile(dir);
}

export function listPersonalSkills(actor: Actor) {
 const root = skillRoot('users', activeSkillActor(actor).userId);
 if (!lstatSync(root, {throwIfNoEntry: false})) return [];
 return readdirSync(root, {withFileTypes: true}).flatMap(entry => {
  if (!entry.isDirectory() || !validSkillId(entry.name)) return [];
  try {
   const {id, description, revision} = snapshot(entry.name, readSkillFile(join(root, entry.name)));
   return [{id, description, revision}];
  } catch {
   // One malformed or unsafe file must not prevent editing the others.
   return [];
  }
 }).sort((a, b) => a.id.localeCompare(b.id));
}

export function readPersonalSkill(actor: Actor, id: string) {
 const dir = directory('users', activeSkillActor(actor).userId, id);
 return snapshot(id, existingSkill(dir));
}

/** Pass the revision returned by readPersonalSkill for edits. Omit it to create a new skill. */
export function savePersonalSkill(actor: Actor, id: string, content: string, revision: string | null = null) {
 const dir = directory('users', activeSkillActor(actor).userId, id);
 checkName(id);
 const skill = snapshot(id, content);
 const exists = lstatSync(dir, {throwIfNoEntry: false});
 checkRevision(revision, exists ? hash(existingSkill(dir)) : null);
 writeSkillFile(dir, content);
 return skill;
}

export function removePersonalSkill(actor: Actor, id: string, revision: string) {
 const skill = readPersonalSkill(actor, id);
 checkRevision(revision, skill.revision);
 const dir = directory('users', actor.userId, id);
 if (readdirSync(dir).length !== 1) fail(409, '目录中有其他文件，请联系管理员');
 unlinkSync(join(dir, 'SKILL.md'));
 rmdirSync(dir);
 return {ok: true};
}

export function skillDestinations(actor: Actor) {
 const allowed = new Set(writableSpaces(actor));
 const rows = db.prepare("SELECT id,name FROM spaces WHERE kind='company' AND id NOT IN ('private','guest','shared') ORDER BY position,created")
  .all() as {id: string, name: string}[];
 return rows.filter(s => allowed.has(s.id));
}

export function managedSkillSpaces(actor: Actor, writable: Set<string>) {
 if (actor.role === 'owner' || actor.role === 'admin') return writable;
 const rows = db.prepare("SELECT space_id FROM space_members WHERE user_id=? AND role='admin'").all(actor.userId);
 return new Set(rows.map(r => String(r.space_id)).filter(id => writable.has(id)));
}

function publicationDirectory(spaceId: string, skillId: string) {
 const dir = directory('spaces', spaceId, skillId);
 checkName(skillId);
 if (lstatSync(dir, {throwIfNoEntry: false})) fail(409, '该空间已有同名技能，请更换标识');
 return dir;
}


/** Recheck the publisher's current space rights and validate the content before storing it. */
export function publishSpaceSkill(actor: Actor, spaceId: string, id: string, content: string) {
 const user = activeSkillActor(actor);
 const spaces = new Set(skillDestinations(user).map(s => s.id));
 if (!managedSkillSpaces(user,spaces).has(spaceId)) fail(403,'需要该空间的技能发布权限');
 const dir = publicationDirectory(spaceId,id);
 const info = snapshot(id,content);
 writeSkillFile(dir,content);
 return {id, revision:info.revision};
}

export function spaceSkillExists(actor: Actor, spaceId: string, id: string) {
 if (!skillDestinations(activeSkillActor(actor)).some(s => s.id === spaceId)) fail(403,'无权访问该空间');
 checkName(id);
 return !!lstatSync(directory('spaces',spaceId,id), {throwIfNoEntry:false});
}
