import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-task-skills-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({extensions: [], mode: 'team'});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, hash, now} = await import('../core/store.ts');
const {extensions, containerExtras} = await import('../core/extensions.ts');
const {containerPath, CONTAINER_PATH} = await import('../core/tasks/container-env.ts');
const {skillRoot, writeSkillFile} = await import('../core/knowledge/skill-files.ts');
const {prepareSkills, readSkill, skillCatalog, releaseSkills, staticSkillConflict} = await import('../core/knowledge/skills.ts');
const {knowledgeRoutes} = await import('../core/broker/routes/knowledge.ts');
const {toolsRoutes} = await import('../core/broker/routes/tools.ts');
after(() => { db.close(); rmSync(tmp, {recursive: true, force: true}); });

const task = (userId, space_id = 'blue', extra = {}) => ({
 id: 't-' + userId, space_id, attempts: 0, status: 'queued', mode: 'work', approved: 1,
 origin: JSON.stringify({platform: 'web', userId, webThread: 'side', ...extra}),
});
const text = (id, body) => `---\nname: ${id}\ndescription: Example\n---\n${body}`;
const save = (base, id, body) => writeSkillFile(join(base, id), text(id, body));
const alice = skillRoot('users', 'alice');
const bob = skillRoot('users', 'bob');
const blue = skillRoot('spaces', 'blue');
const red = skillRoot('spaces', 'red');
save(alice, 'personal-note', 'Alice');
save(bob, 'personal-note', 'Bob');
save(blue, 'team-report', 'Blue team');
save(red, 'team-report', 'Red team');
save(alice, 'team-report', 'Shadow');
const extDir = join(tmp, 'ext');
const fixture = join(extDir, 'skills', 'stable-pack');
mkdirSync(fixture, {recursive: true});
writeFileSync(join(fixture, 'SKILL.md'), text('trusted-alias', 'Pack'));
extensions.push({
 name: 'packs', dir: extDir,
 skillDirs: ctx => [join(ctx.userSkillDir || '/', 'extra'), bob, red, join(alice, 'escape')],
 container: () => ({path: ['/opt/tools/shim', '/opt/tools/shim'], appendPath: ['/opt/user-env/bin', '/bin', '', 'relative', '/a:/b']}),
});

test('system tools keep priority over user binaries and preserve trusted shims', () => {
 const extra = containerExtras(task('alice'), 'runner');
 assert.equal(containerPath(extra), '/opt/tools/shim:' + CONTAINER_PATH + ':/opt/user-env/bin');
});

test('task catalogs partition users, teams and public callers and reserve static aliases', () => {
 assert.equal(staticSkillConflict('trusted-alias'), true);
 save(alice, 'trusted-alias', 'Attempted shadow');
 save(alice, 'stable-pack', 'Attempted shadow');
 assert.match(readSkill('trusted-alias', task('alice')).content, /Pack/);
 assert.match(readSkill('personal-note', task('alice')).content, /Alice/);
 assert.match(readSkill('personal-note', task('bob')).content, /Bob/);
 assert.match(readSkill('team-report', task('alice')).content, /Blue team/);
 assert.match(readSkill('team-report', task('alice', 'red')).content, /Red team/);
 assert.equal(skillCatalog().some(s => s.id === 'team-report'), false);
 assert.throws(() => readSkill('personal-note', task('alice', 'blue', {sharedThread: true})), {statusCode: 404});
 for (const t of [task('alice', 'guest'), task('alice', 'blue', {platform: 'hook'}), {...task('alice'), mode: 'distill'}]) {
  assert.throws(() => readSkill('personal-note', t), {statusCode: 404});
  assert.throws(() => readSkill('team-report', t), {statusCode: 404});
 }
});

test('extra collections stay in scope, refuse symlinked ancestors, skills and files', () => {
 save(bob, 'other-user', 'hidden');
 save(red, 'other-space', 'hidden');
 symlinkSync(bob, join(alice, 'escape'));
 symlinkSync(join(bob, 'other-user'), join(alice, 'other-user'));
 mkdirSync(join(alice, 'fake'));
 symlinkSync(join(bob, 'other-user', 'SKILL.md'), join(alice, 'fake', 'SKILL.md'));
 const nested = join(alice, 'extra', 'extra-skill');
 mkdirSync(nested, {recursive: true});
 writeFileSync(join(nested, 'SKILL.md'), text('extra-skill', 'Dynamic'));
 assert.throws(() => save(alice, 'fake', 'x'));
 assert.throws(() => skillRoot('users', '../bob'));
 assert.match(readSkill('extra-skill', task('alice')).content, /Dynamic/);
 for (const id of ['other-user', 'other-space', 'fake']) assert.throws(() => readSkill(id, task('alice')), {statusCode: 404});
});

test('worker copies extension resources and skips unsafe bundles without mounting their host paths', () => {
 const base = join(alice, 'extra');
 for (const id of ['valid-pack', 'broken-pack']) {
  const dir = join(base, id);
  mkdirSync(join(dir, 'scripts'), {recursive: true});
  writeFileSync(join(dir, 'SKILL.md'), text(id, 'Example'));
  writeFileSync(join(dir, 'scripts', 'demo.sh'), 'echo OK', {mode: 0o755});
 }
 symlinkSync(join(bob, 'personal-note', 'SKILL.md'), join(base, 'broken-pack', 'scripts', 'bad'));
 const t = task('alice');
 const run = prepareSkills(t, 1);
 const bind = run.args.find(arg => arg.endsWith(':/opt/worker/skills:ro')).split(':')[0];
 assert.equal(readFileSync(join(bind, 'valid-pack', 'scripts', 'demo.sh'), 'utf8'), 'echo OK');
 assert.equal(existsSync(join(bind, 'broken-pack')), false);
 assert.equal(run.catalog.some(s => s.id === 'broken-pack'), false);
 assert.equal(run.args.some(arg => arg.includes(alice)), false);
 releaseSkills(t.id, 1);
});

test('worker mounts, broker skills and tool routes share the frozen view of the same task', async () => {
 const t = task('owner', 'private', {platform: 'dashboard', isOwner: true});
 const owner = skillRoot('users', 'owner');
 save(owner, 'private-skill', 'Before');
 const run = prepareSkills(t, 1);
 const bind = run.args.find(arg => arg.endsWith(':/opt/worker/skills:ro')).split(':')[0];
 const file = join(bind, 'private-skill', 'SKILL.md');
 assert.equal(run.catalog.find(s => s.id === 'private-skill').path, '/opt/worker/skills/private-skill/SKILL.md');
 assert.equal(JSON.stringify(run.catalog).includes(tmp), false);
 assert.equal(existsSync(join(bind, 'personal-note')), false);
 save(owner, 'private-skill', 'After');
 assert.match(readFileSync(file, 'utf8'), /Before/);
 prepareSkills(t, 2);
 assert.match(readSkill('private-skill', {...t, status: 'running', attempts: 2}).content, /After/);
 releaseSkills(t.id, 2);
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,attempts,created,updated) VALUES(?,?,'T','','running','work',?,1,?,?)")
  .run(t.id, t.space_id, t.origin, now(), now());
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash('test-skill-token'), t.id, t.space_id, Date.now()+60000);
 const app = fastify();
 knowledgeRoutes(app);
 toolsRoutes(app);
 try {
  for (const url of ['/skills', '/tool']) {
   const post = name => app.inject({method: 'POST', url, headers: {authorization: 'Bearer test-skill-token'}, payload: {tool: 'skills', name, userId: 'alice'}});
   assert.deepEqual((await post()).json(), run.catalog);
   assert.match((await post('private-skill')).json().content, /Before/);
   assert.equal((await post('personal-note')).statusCode, 404);
  }
  const swapped = {...task('alice'), id: t.id, attempts: 1, status: 'running'};
  assert.throws(() => readSkill('private-skill', swapped), {statusCode: 404});
 } finally { await app.close(); releaseSkills(t.id, 1); }
 assert.equal(existsSync(file), false);
 assert.match(readSkill('private-skill', t).content, /After/);
});
