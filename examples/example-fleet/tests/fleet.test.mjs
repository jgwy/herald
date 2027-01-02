import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import Fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'fleet-'));
const teamOrigin = 'https://team.example';
const personalOrigin = 'https://solo.example';
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, owner: {name: 'Owner'}, extensions: []});
process.env.HERALD_DATA = join(root, 'local');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_FLEET_ORIGINS = teamOrigin;
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, setActor, listSpaces} = await import('#herald/sdk');
const {default: extension} = await import('../index.ts');
const {createFleet, migrate, allowedOrigins} = await import('../protocol.ts');
after(() => {
 db.close();
 rmSync(root, {recursive: true, force: true});
});

test('only administrators can configure or read peers, and only pinned HTTPS origins are eligible', async t => {
 assert.equal(extension.optIn, true);
 assert.deepEqual(allowedOrigins([teamOrigin, 'http://test.example', 'https://user@host.example', teamOrigin + '/path'].join(',')), [teamOrigin]);
 extension.migrations[0].up(db);
 const app = Fastify();
 t.after(() => app.close());
 app.addHook('onRequest', async req => {
  const role = req.headers.role;
  if (role) setActor(req, {role, userId: role, isOwner: role === 'owner', spaces: listSpaces().map(s => s.id)});
 });
 extension.routes(app);
 const hook = '/api/hooks/example-fleet';
 app.register(async scope => {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('*', {parseAs: 'buffer'}, (_req, body, done) => done(null, body));
  extension.hooks(scope);
 }, {prefix: hook});
 const call = (role, payload) => app.inject({url: '/api/example-fleet', method: payload ? 'POST' : 'GET', headers: {role}, payload});
 for (const role of ['guest', 'member']) {
  assert.equal((await call(role)).statusCode, 403);
  assert.equal((await call(role, {op: 'sync'})).statusCode, 403);
 }
 const view = (await call('admin')).json();
 assert.deepEqual(Object.keys(view).sort(), ['key', 'mode', 'origins', 'peers']);
 assert.equal(view.key.length, 43);
 const remote = new DatabaseSync(':memory:');
 t.after(() => remote.close());
 migrate(remote);
 const team = createFleet(remote, generateKeyPairSync('ed25519').privateKey, true, [personalOrigin], async (_origin, payload) => {
  const result = await app.inject({url: hook + '/exchange', method: 'POST', headers: {'content-type': 'application/json'}, payload});
  assert.equal(result.statusCode, 200);
  return result.body;
 });
 t.mock.method(globalThis, 'fetch', async (url, options) => {
  assert.equal(url, teamOrigin + hook + '/exchange');
  assert.equal(options.redirect, 'error');
  return new Response(team.receive(options.body));
 });
 await team.apply({op: 'grant', origin: personalOrigin, peer: view.key});
 const grant = {op: 'grant', origin: personalOrigin, peer: team.snapshot().key};
 assert.equal((await call('admin', grant)).statusCode, 403);
 assert.equal((await call('owner', {...grant, origin: teamOrigin})).statusCode, 200);
 const send = {op: 'send', peer: grant.peer, id: randomUUID(), title: 'Open call'};
 for (const extra of [{reviewed: false}, {reviewed: true, body: 'private'}, {reviewed: true, title: 'a\nb'}, {reviewed: true, title: 'token=' + randomUUID()}]) {
  assert.equal((await call('admin', {...send, ...extra})).statusCode, 400);
 }
 assert.equal((await call('admin', {...send, reviewed: true})).statusCode, 200);
 await team.apply({op: 'decide', peer: view.key, id: send.id, status: 'accepted'});
 await team.apply({...send, id: randomUUID(), peer: view.key, title: 'Review response', reviewed: true});
 assert.equal((await call('owner', {op: 'sync'})).statusCode, 200);
 const [peer] = (await call('owner')).json().peers;
 assert.equal(peer.outgoing[0].status, 'accepted');
 assert.equal(peer.incoming[0].title, 'Review response');
});

async function pair(t) {
 const a = new DatabaseSync(':memory:');
 const b = new DatabaseSync(':memory:');
 t.after(() => { a.close(); b.close(); });
 migrate(a);
 migrate(b);
 const clock = {at: Date.now()};
 const now = () => clock.at;
 const wire = [];
 const transport = async (origin, raw) => {
  const receiver = origin === teamOrigin ? team : solo;
  const response = receiver.receive(raw);
  wire.push({raw, response});
  if (clock.lost && JSON.parse(JSON.parse(raw).body).data.op === 'propose') throw Error('lost receipt');
  return clock.forge ? response.replace('team', 'personal') : response;
 };
 const team = createFleet(a, generateKeyPairSync('ed25519').privateKey, true, [personalOrigin], transport, now);
 const solo = createFleet(b, generateKeyPairSync('ed25519').privateKey, false, [teamOrigin], transport, now);
 const grant = {op: 'grant', origin: personalOrigin, peer: solo.snapshot().key};
 const send = {op: 'send', peer: team.snapshot().key, id: randomUUID(), title: 'Public release review', reviewed: true};
 await solo.apply({op: 'grant', origin: teamOrigin, peer: send.peer});
 return {team, solo, clock, wire, grant, send};
}

test('a signed exchange shares only the approved title, supports lost receipts, refusal and acceptance in either mode', async t => {
 const {team, solo, clock, wire, grant, send} = await pair(t);
 await solo.apply({op: 'sync'});
 assert.equal(solo.snapshot().peers[0].online, false);
 await team.apply(grant);
 clock.lost = true;
 await assert.rejects(solo.apply(send), {statusCode: 502});
 const sent = wire.at(-1).raw;
 assert.deepEqual(Object.keys(JSON.parse(JSON.parse(sent).body).data.proposal).sort(), ['expires', 'id', 'title']);
 assert.throws(() => team.receive(sent));
 assert.throws(() => team.receive(sent.replace('Public', 'Edited')));
 clock.lost = false;
 await solo.apply(send);
 assert.equal(team.snapshot().peers[0].incoming.length, 1);
 assert.equal(solo.snapshot().peers[0].mode, 'team');
 assert.equal(solo.snapshot().peers[0].outgoing[0].status, 'pending');
 await assert.rejects(solo.apply({...send, title: 'Modified'}), {statusCode: 409});
 const decide = {op: 'decide', peer: grant.peer, id: send.id, status: 'declined'};
 await team.apply(decide);
 await team.apply(decide);
 await assert.rejects(team.apply({...decide, status: 'accepted'}), {statusCode: 409});
 await solo.apply({op: 'sync'});
 assert.equal(solo.snapshot().peers[0].outgoing[0].status, 'declined');
 assert.ok(!wire.at(-1).response.includes(send.title));
 const reverse = {...send, peer: grant.peer, id: randomUUID()};
 await team.apply(reverse);
 await solo.apply({...decide, id: reverse.id, peer: send.peer, status: 'accepted'});
 await team.apply({op: 'sync'});
 assert.equal(team.snapshot().peers[0].outgoing[0].status, 'accepted');
 assert.equal(team.snapshot().peers[0].mode, 'personal');
});

test('unverified response stops before disclosure, revocation invalidates access and expired proposals vanish', async t => {
 const {team, solo, clock, grant, wire, send} = await pair(t);
 await team.apply(grant);
 clock.forge = true;
 await assert.rejects(solo.apply(send), {statusCode: 502});
 assert.ok(!wire.some(x => x.raw.includes(send.title)));
 clock.forge = false;
 await solo.apply(send);
 await team.apply({op: 'revoke', peer: grant.peer});
 assert.deepEqual(team.snapshot().peers, []);
 await solo.apply({op: 'sync'});
 assert.equal(solo.snapshot().peers[0].online, false);
 await team.apply(grant);
 assert.deepEqual(team.snapshot().peers[0].incoming, []);
 const next = {...send, id: randomUUID()};
 await solo.apply(next);
 clock.at += 86_400_000;
 await assert.rejects(team.apply({op: 'decide', peer: grant.peer, id: next.id, status: 'accepted'}), {statusCode: 409});
 assert.deepEqual(team.snapshot().peers[0].incoming, []);
 assert.deepEqual(solo.snapshot().peers[0].outgoing, []);
});
