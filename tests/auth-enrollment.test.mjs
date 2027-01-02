import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import {Secret, TOTP} from 'otpauth';

const root = mkdtempSync(join(tmpdir(), 'herald-enroll-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({mode: 'team', extensions: []});
delete process.env.HERALD_OWNER_CLAIM_PROVIDERS;
delete process.env.HERALD_TEAM_INVITE_PROVIDERS;
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, migrateOwnerUser, saveCredential} = await import('../core/store.ts');
const {loginRoutes} = await import('../channels/cli/login.ts');
const {authRoutes, authenticated} = await import('../core/api/auth.ts');
const {usersRoutes} = await import('../core/api/users.ts');
const {extensions} = await import('../core/extensions.ts');
const {mountAuthProviders} = await import('../core/extension-auth.ts');
const {dashboardInitialized, personalOnboarded, personalOnboardingComplete, completePersonalOnboarding} = await import('../core/sdk/auth.ts');
const setup = join(process.env.HERALD_DATA, 'control', 'setup-token');
const cookies = response => Object.fromEntries(response.cookies.map(c => [c.name, c.value]));
let enabled = true;
// The test provider stands in for upstream verification. Never accept an identity from request data.
const owner = {tenant: 'north', subject: 'owner-id'};
const member = {tenant: 'north', subject: 'member-id'};
const provider = id => ({
 id, label: id, startUrl: '/api/auth/' + id + '/start', enabled: () => enabled,
 routes(scope, context) {
  for (const [name, identity] of Object.entries({owner, member, other: {...member, subject: 'other-id'}, south: {...member, tenant: 'south'}})) {
   scope.get('/stage-' + name, async (_, reply) => { context.prepareIdentityClaim(reply, identity); return {}; });
   scope.post('/accept-' + name, async (req, reply) => { context.acceptInvitation(reply, req.body.token, identity); return {}; });
  }
  scope.route({method: ['GET', 'POST'], url: '/own', handler: async (req, reply) => {
   context.claimInitialOwner(reply, req.body?.token, owner);
   return {};
  }});
  scope.post('/unbind', async req => { context.unbindIdentity(req, owner); return {}; });
  scope.post('/direct', async (_, reply) => { context.startSession(reply, 'owner'); return {}; });
  scope.post('/signin', async (_, reply) => { context.startIdentitySession(reply, owner); return {}; });
 },
});
extensions.push({name: 'directory', authProviders: [provider('org'), provider('secondary')]});
after(() => {
 db.close();
 rmSync(root, {force: true, recursive: true});
});

async function boot(t) {
 const app = Fastify();
 t.after(() => app.close());
 await app.register(cookie);
 app.setErrorHandler((err, _req, reply) => reply.code(err.name === 'ZodError' ? 400 : err.statusCode || 500).send({}));
 app.addHook('onRequest', async req => { authenticated(req); });
 await authRoutes(app);
 await usersRoutes(app);
 loginRoutes(app);
 mountAuthProviders(app);
 return (url, method = 'GET', payload, cookies) => app.inject({url: '/api/' + url, method, payload, cookies});
}

test.beforeEach(() => {
 db.exec('DELETE FROM user_identities; DELETE FROM users; DELETE FROM admin; DELETE FROM sessions; DELETE FROM team_invitations; DELETE FROM space_members');
 enabled = true;
 delete process.env.HERALD_OWNER_CLAIM_PROVIDERS;
 delete process.env.HERALD_TEAM_INVITE_PROVIDERS;
});

test('cancellation discards the staged identity and a verified provider can finish its own POST', async t => {
 process.env.HERALD_OWNER_CLAIM_PROVIDERS = 'org';
 const call = await boot(t);
 const token = readFileSync(setup, 'utf8').trim();
 const ticket = cookies(await call('auth/org/stage-owner'));
 assert.equal((await call('auth/claim/cancel', 'POST', {}, ticket)).statusCode, 200);
 assert.equal((await call('auth/claim', 'POST', {token}, ticket)).statusCode, 403);
 const result = await call('auth/org/own', 'POST', {token});
 assert.equal(result.statusCode, 200);
 assert.equal((await call('auth/status', 'GET', undefined, cookies(result))).json().actor.userId, 'owner');
});

test('setup and join need both deployment permission and an independent one-use credential', async t => {
 const call = await boot(t);
 const token = readFileSync(setup, 'utf8').trim();
 assert.equal(dashboardInitialized(), false);
 assert.equal((await call('auth/org/own', 'POST', {token})).statusCode, 403);
 process.env.HERALD_OWNER_CLAIM_PROVIDERS = 'org';
 assert.equal((await call('auth/secondary/own', 'POST', {token})).statusCode, 403);
 assert.equal((await call('auth/org/own')).statusCode, 405);
 assert.equal((await call('auth/org/own', 'POST', {token: '错误'})).statusCode, 403);
 assert.equal((await call('auth/claim', 'POST', {token, identity: owner})).statusCode, 403);
 const stage = await call('auth/org/stage-owner');
 assert.equal(stage.cookies.length, 1);
 assert.ok(stage.cookies[0].httpOnly);
 const ticket = cookies(stage);
 const status = (await call('auth/status', 'GET', undefined, ticket)).json();
 assert.equal(status.authenticated, false);
 assert.deepEqual(status.pendingClaim, {kind: 'owner', label: 'org', provider: 'org'});
 assert.ok(!JSON.stringify(status).includes(owner.subject));
 const finish = () => call('auth/claim', 'POST', {token}, ticket);
 enabled = false;
 assert.equal((await finish()).statusCode, 403);
 enabled = true;
 const result = await finish();
 assert.equal(result.statusCode, 200);
 assert.equal((await finish()).statusCode, 403);
 assert.equal((await call('auth/org/own', 'POST', {token})).statusCode, 409);
 assert.equal(existsSync(setup), false);
 assert.equal(personalOnboarded(), true);
 assert.equal(personalOnboardingComplete(), false);
 assert.equal(completePersonalOnboarding(), true);
 assert.equal(personalOnboardingComplete(), true);
 assert.equal(migrateOwnerUser(), false);
 const session = cookies(result);
 const restarted = await boot(t);
 assert.equal(existsSync(setup), false);
 const me = (await restarted('auth/status', 'GET', undefined, session)).json();
 assert.equal(me.actor.role, 'owner');
 assert.equal(me.passwordlessOwner, true);
 assert.equal((await call('users/owner', 'PATCH', {password: 'long-test-password'}, session)).statusCode, 409);
 assert.equal((await call('auth/org/unbind', 'POST', {}, session)).statusCode, 409);
 assert.equal((await call('auth/secondary/direct', 'POST')).statusCode, 403);
 assert.equal((await call('auth/setup', 'POST', {setupToken: token})).statusCode, 409);
 assert.equal((await call('auth/login', 'POST', {username: 'owner', password: 'sso-only'})).statusCode, 401);
 const invite = {provider: 'org', tenant: 'north', subject: member.subject, displayName: 'Member', role: 'member',
  spaces: [{spaceId: 'shared', role: 'viewer'}]};
 const issue = (changes, actor = session) => call('users/invitations', 'POST', {...invite, ...changes}, actor);
 assert.equal((await issue()).statusCode, 403);
 process.env.HERALD_TEAM_INVITE_PROVIDERS = 'org,secondary';
 for (const role of ['owner','admin']) assert.equal((await issue({role})).statusCode, 400);
 assert.equal((await issue({spaces: []})).statusCode, 400);
 assert.equal((await issue({spaces: [{spaceId: 'private', role: 'member'}]})).statusCode, 403);
 const fresh = (await issue()).json();
 assert.ok(fresh.token);
 const list = await call('users', 'GET', undefined, session);
 assert.ok(!list.body.includes(fresh.token));
 assert.equal(list.json().invitations.length, 1);
 const accept = (name, code, id = 'org') => call('auth/' + id + '/accept-' + name, 'POST', {token: code, role: 'owner', spaces: ['private']});
 assert.equal((await accept('owner', fresh.token)).statusCode, 409);
 assert.equal((await accept('south', fresh.token)).statusCode, 403);
 assert.equal((await accept('other', fresh.token)).statusCode, 403);
 assert.equal((await accept('member', fresh.token, 'secondary')).statusCode, 403);
 const joined = await accept('member', fresh.token);
 assert.equal(joined.statusCode, 200);
 const user = (await call('auth/status', 'GET', undefined, cookies(joined))).json().actor;
 assert.equal(user.role, 'member');
 assert.deepEqual(user.spaces, ['shared']);
 assert.equal(personalOnboardingComplete(user.userId), false);
 assert.equal(db.prepare('SELECT role FROM space_members WHERE user_id=?').get(user.userId).role, 'viewer');
 assert.equal((await issue({}, cookies(joined))).statusCode, 403);
 saveCredential('private', 'feishu_login', {appId: 'fixture', appSecret: 'fixture'});
 assert.equal((await call('auth/feishu/start?purpose=bind', 'GET', undefined, cookies(joined))).statusCode, 403);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM team_invitations').get().n, 0);
 const unrestricted = (await issue({subject: undefined})).json();
 assert.equal((await call('users/invitations/' + unrestricted.id, 'DELETE', undefined, session)).statusCode, 200);
 assert.equal((await accept('other', unrestricted.token)).statusCode, 403);
 const last = (await issue({subject: undefined})).json();
 db.exec('UPDATE team_invitations SET expires=0');
 assert.equal((await accept('other', last.token)).statusCode, 403);
 const guestInvite = (await issue({role: 'guest', subject: undefined})).json();
 const guestTicket = cookies(await call('auth/org/stage-other'));
 const guest = await call('auth/claim', 'POST', {token: guestInvite.token}, guestTicket);
 assert.equal(guest.statusCode, 200);
 assert.equal((await accept('south', guestInvite.token)).statusCode, 403);
 enabled = false;
 assert.equal((await call('auth/status', 'GET', undefined, session)).json().authenticated, false);
 enabled = true;
 assert.equal((await call('auth/status', 'GET', undefined, session)).json().authenticated, false);
 assert.equal((await call('auth/org/signin', 'POST')).statusCode, 200);
});

test('password plus TOTP setup still works and invalidates outstanding identity claims', async t => {
 process.env.HERALD_OWNER_CLAIM_PROVIDERS = 'org';
 const call = await boot(t);
 const ticket = cookies(await call('auth/org/stage-owner'));
 const setupToken = readFileSync(setup, 'utf8').trim();
 const login = {username: 'boss', password: 'long-test-password'};
 const start = await call('auth/setup', 'POST', {...login, setupToken});
 const secret = Secret.fromBase32(start.json().secret);
 const code = new TOTP({secret}).generate();
 const finish = await call('auth/setup/finish', 'POST', {code}, cookies(start));
 assert.equal(finish.statusCode, 200);
 assert.equal((await call('auth/claim', 'POST', {token: setupToken}, ticket)).statusCode, 409);
 const recovery = finish.json().recovery[0];
 const useCode = () => call('auth/login', 'POST', {...login, code: recovery});
 assert.equal((await useCode()).statusCode, 200);
 assert.equal((await useCode()).statusCode, 401);
 assert.equal(personalOnboardingComplete(), false);
});
