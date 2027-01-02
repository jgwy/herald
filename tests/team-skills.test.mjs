import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const tmp = mkdtempSync(join(tmpdir(), 'herald-team-skills-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode:'team',agent:{name:'Agent'}, owner:{name:'Owner'}});
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db, root, now} = await import('../core/store.ts');
const {runPluginMigrations, savePersonalSkill} = await import('../core/sdk.ts');
const {skillCatalog, readSkill} = await import('../core/knowledge/skills.ts');
const {actorForUserId} = await import('../core/auth/actor.ts');
const {authenticated, startSession} = await import('../core/api/auth.ts');
const {default:review} = await import('../examples/example-skill-review/index.ts');
const teamSkills=review.services.review.api;
runPluginMigrations({...review,name:'example-skill-review'});
const {opsTool} = await import('../core/broker/ops.ts');

const app = Fastify();
await app.register(cookie);
app.addHook('onRequest', async (req, reply) => {
 if (!authenticated(req)) return reply.code(401).send({error:'login'});
});
app.setErrorHandler((error, _req, reply) => {
 reply.code(error.name === 'ZodError' ? 400 : error.statusCode || 500).send({error:error.message});
});
review.routes(app);
after(async () => {
 await app.close();
 db.close();
 rmSync(tmp, {recursive:true, force:true});
});

const cookies = new Map();
for (const id of ['alpha','beta']) {
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(id,id,now());
}
for (const [id, role, membership] of [
 ['owner','owner'], ['admin','admin'], ['alice','member','member'], ['bob','member','member'],
 ['lead','member','admin'], ['viewer','member','viewer'], ['guest','guest','admin'],
]) {
 db.prepare('INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)').run(id,id,role,now(),now());
 if (membership) db.prepare("INSERT INTO space_members VALUES('alpha',?,?,?)").run(id,membership,now());
 startSession({setCookie(name, value) { cookies.set(id, {[name]:value}); }}, id);
}

async function send(user, path = '', method = 'GET', payload, expected = 200) {
 const response = await app.inject({method, url:'/api/team-skills' + path, cookies:cookies.get(user), payload});
 assert.equal(response.statusCode, expected, user + ' ' + method + ' ' + path + ' ' + response.body.slice(0,200));
 return response.json();
}
const text = (id, content = 'First version') => `---\nname: ${id}\ndescription: Short summary\n---\n\n${content}`;
const create = (id, user = 'alice') => send(user, '/personal/' + id, 'PUT', {content:text(id),revision:null});
const submit = (s, reviewerId = 'lead', spaceId = 'alpha', user = 'alice', expected = 200) =>
 send(user, '/proposals', 'POST', {skillId:s.id, revision:s.revision, reviewerId, spaceId}, expected);
const task = (userId, space_id, sharedThread) => ({space_id, mode:'work', origin:JSON.stringify({platform:'web', userId, sharedThread})});

test('personal edits are private, version checked, and limited to a single SKILL.md', async () => {
 await send('anonymous','', 'GET', undefined, 401);
 await send('guest','', 'GET', undefined, 403);
 const s = await create('private-notes');
 const path = '/personal/' + s.id;
 for (const other of ['owner','bob']) {
  assert.deepEqual((await send(other)).skills, []);
  await send(other, path, 'GET', undefined, 404);
  await send(other, path, 'DELETE', {revision:s.revision}, 404);
 }
 await send('alice',path,'PUT',{content:s.content,revision:null},409);
 await send('alice',path,'PUT',{content:s.content,revision:s.revision,userId:'bob'},400);
 await send('alice',path,'PUT',{content:text('other'),revision:s.revision},400);
 await send('alice',path,'PUT',{content:text(s.id,'a'.repeat(65536)),revision:s.revision},400);
 const changed = await send('alice',path,'PUT',{content:text(s.id,'Changed'),revision:s.revision});
 await send('alice',path,'DELETE',{revision:s.revision},409);
 assert.equal(readSkill(s.id,task('alice','alpha',false)).content,changed.content);
 assert.ok(!skillCatalog(task('bob','alpha',false)).some(skill => skill.id === s.id));
 assert.ok(!skillCatalog(task('alice','alpha',true)).some(skill => skill.id === s.id));
 await send('alice',path,'DELETE',{revision:changed.revision});
 await send('alice',path,'GET',undefined,404);
});

test('only the designated administrator publishes the frozen snapshot to the requested team', async () => {
 const s = await create('team-summary');
 const {targets} = await send('alice');
 assert.deepEqual(targets.map(t => t.id),['alpha']);
 assert.deepEqual(targets[0].reviewers.map(r => r.id),['admin','lead','owner']);
 for (const id of ['bob','guest','alice']) await submit(s,id,'alpha','alice',403);
 for (const space of ['beta','private','shared']) await submit(s,'admin',space,'alice',403);
 await submit(await create('viewer-draft','viewer'),'admin','alpha','viewer',403);
 await submit(await create('lead-draft','lead'),'lead','alpha','lead',403);
 const {id} = await submit(s);
 await submit(s,'admin','alpha','alice',409);
 const path = '/proposals/' + id;
 for (const other of ['owner','admin','bob']) {
  assert.ok(!(await send(other)).proposals.some(p => p.id === id));
  await send(other,path,'GET',undefined,404);
  await send(other,path,'POST',{action:'publish'},404);
 }
 await send('alice',path,'POST',{action:'publish'},403);
 const changed = await send('alice','/personal/' + s.id,'PUT',{content:text(s.id,'Updated'),revision:s.revision});
 assert.equal((await send('lead',path)).content,s.content);
 assert.equal((await send('lead',path,'POST',{action:'publish',note:'Ready'})).status,'published');
 await send('lead',path,'POST',{action:'publish'},409);
 assert.equal((await send('alice',path)).note,'Ready');
 assert.equal(readSkill(s.id,task('bob','alpha',true)).content,s.content);
 assert.equal(readSkill(s.id,task('alice','beta',false)).content,changed.content);
 assert.ok(!skillCatalog(task('bob','beta',true)).some(skill => skill.id === s.id));
 assert.ok(!skillCatalog().some(skill => skill.id === s.id));
 await submit(changed,'lead','alpha','alice',409);
 assert.equal(db.prepare('SELECT count(*) AS n FROM documents').get().n,0);
});

test('review checks live membership for both parties and respects rejection and withdrawal', async () => {
 const s = await create('policy-draft');
 const path = '/proposals/' + (await submit(s)).id;
 const role = db.prepare("UPDATE space_members SET role=? WHERE user_id=? AND space_id='alpha'");
 role.run('member','lead');
 await send('lead',path,'POST',{action:'publish'},404);
 role.run('admin','lead');
 role.run('viewer','alice');
 await send('lead',path,'POST',{action:'publish'},403);
 role.run('member','alice');
 await send('lead',path,'POST',{action:'reject', note:'Please revise'});
 assert.equal((await send('alice',path)).status,'rejected');
 const second = '/proposals/' + (await submit(s,'admin')).id;
 await send('admin',second,'POST',{action:'withdraw'},403);
 await send('alice',second,'POST',{action:'withdraw'});
 await send('admin',second,'POST',{action:'publish'},409);
 assert.ok(!existsSync(join(root,'skills','spaces','alpha',s.id)));
});

test('SDK preserves narrowed scopes and refuses traversal, symlinks and publish collisions', async () => {
 const user = actorForUserId('alice');
 const s = savePersonalSkill(user,'guarded',text('guarded'));
 assert.throws(() => teamSkills.propose({...user,spaces:[]},s.id,s.revision,'alpha','admin'), {statusCode:403});
 assert.throws(() => teamSkills.readPersonalSkill(user,'../bob'), {statusCode:400});
 const mine = join(root,'skills','users','alice');
 symlinkSync(tmp,join(mine,'unsafe'));
 assert.throws(() => teamSkills.savePersonalSkill(user,'unsafe',text('unsafe')), {statusCode:409});
 mkdirSync(join(mine,'bad-file'));
 const outside = join(tmp,'outside');
 writeFileSync(outside,'keep');
 symlinkSync(outside,join(mine,'bad-file','SKILL.md'));
 assert.throws(() => teamSkills.readPersonalSkill(user,'bad-file'), {statusCode:409});
 assert.throws(() => teamSkills.savePersonalSkill(user,'bad-file',text('bad-file')), {statusCode:409});
 const {id} = await submit(s,'admin');
 const target = join(root,'skills','spaces','alpha');
 mkdirSync(target,{recursive:true});
 symlinkSync(tmp,join(target,s.id));
 await send('admin','/proposals/'+id,'POST',{action:'publish'},409);
 assert.equal((await send('alice','/proposals/'+id)).status,'pending');
 assert.equal(readFileSync(outside,'utf8'),'keep');
 assert.ok(!existsSync(join(tmp,'SKILL.md')));
});

test('even owner operations cannot read private snapshots via a table or view', async () => {
 const task = {space_id:'private', mode:'work', origin:JSON.stringify({platform:'dashboard', userId:'owner'})};
 const query = sql => opsTool({task}, {action:'sql', query:sql});
 db.exec('CREATE VIEW draft_preview AS SELECT content FROM private_skill_proposals');
 await assert.rejects(query('SELECT content FROM private_skill_proposals'), {statusCode:403});
 await assert.rejects(query('SELECT * FROM draft_preview'), {statusCode:403});
 assert.equal((await query("SELECT id FROM spaces WHERE id='alpha'")).count, 1);
});

test('preview validation uses the publication parser and performs no write',async()=>{
 const {validateSkillMarkdown}=await import('../core/sdk.ts');
 assert.deepEqual(validateSkillMarkdown('demo','---\nname: demo\ndescription: A demo\n---\nHello'),
  {ok:true,id:'demo',name:'demo',description:'A demo'});
 assert.equal(validateSkillMarkdown('demo','---\nname: other\ndescription: mismatch\n---\nHello').ok,false);
});
