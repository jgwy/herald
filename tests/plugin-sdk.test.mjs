import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const sharedDir = mkdtempSync(join(tmpdir(), 'herald-sdk-'));
process.env.HERALD_DATA = sharedDir;
process.env.HERALD_KEY = join(sharedDir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
test.after(() => rmSync(sharedDir, {recursive: true, force: true}));

function setupEnv() {
 return sharedDir;
}

test('plugin migrations run transactionally once and stay idempotent', async t => {
 setupEnv(t);
 const {db} = await import('../core/store.ts');
 const {runPluginMigrations} = await import('../core/extension-loader.ts');

 let runs = 0;
 const plugin = {
  name: 'mig-demo',
  migrations: [
   {
    version: 1,
    name: 'create_items',
    up: (conn) => {
     runs++;
     conn.exec('CREATE TABLE IF NOT EXISTS mig_demo_items (id INTEGER PRIMARY KEY, label TEXT)');
     conn.prepare('INSERT INTO mig_demo_items(label) VALUES(?)').run('alpha');
    },
   },
  ],
 };

 assert.equal(runPluginMigrations(plugin), 1);
 assert.equal(runPluginMigrations(plugin), 0);
 assert.equal(runs, 1);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mig_demo_items').get().n, 1);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin=?').get('mig-demo').n, 1);

 // A failing migration rolls back its DDL/DML and is not recorded as applied.
 const badPlugin = {
  name: 'mig-bad',
  migrations: [
   {
    version: 1,
    name: 'partial_fail',
    up: (conn) => {
     conn.exec('CREATE TABLE IF NOT EXISTS mig_bad_tbl (id INTEGER PRIMARY KEY)');
     conn.prepare('INSERT INTO mig_bad_tbl(id) VALUES(1)').run();
     throw new Error('boom');
    },
   },
  ],
 };
 assert.throws(() => runPluginMigrations(badPlugin), /boom/);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin=?').get('mig-bad').n, 0);
});

test('extension hooks: inbound, outboundChecks, routeTask, selectHarness, runtimeFacts, registerTaskRole, emitCoreEvent', async t => {
 setupEnv(t);
 await import('../core/store.ts');
 const {extensions} = await import('../core/extension-loader.ts');
 const {
  inboundBefore,
  inboundCommand,
  extensionOutboundChecks,
  extensionRouteTask,
  extensionSelectHarness,
  runtimeFacts,
  emitCoreEvent,
 } = await import('../core/extension-hooks.ts');
 const {registerTaskRole, taskRoles} = await import('../core/harness-registry.ts');
 const {outboundProblems} = await import('../core/conversation/outbound.ts');

 const events = [];
 const fakeExt = {
  name: 'sdk-hook-test',
  dir: resolve('extensions'),
  manifest: {name: 'sdk-hook-test', version: '1.0.0', description: 'test'},
  inbound: {
   before: async (m) => {
    if (m.text === 'BLOCK') return {drop: true};
    if (m.text === 'PING') return {reply: 'PONG'};
    if (m.text === 'raw') return {text: 'normalized'};
    return null;
   },
   commands: {
    '/hello': {
     description: 'greet',
     run: (arg) => `hi ${arg || 'world'}`,
    },
    '/admin': {
     description: 'owner only',
     ownerOnly: true,
     run: () => 'secret-ok',
    },
   },
  },
  outboundChecks: (_origin, body) => body.includes('FORBIDDEN_TOKEN') ? ['Blocked token'] : [],
  routeTask: (task) => task.title?.includes('[ops]') ? {role: 'ops-triage', tier: 'fast', reason: 'tag match'} : null,
  selectHarness: (_task, role, candidates) => role === 'ops-triage' && candidates.includes('codex') ? 'codex' : null,
  runtimeFacts: () => ({demoFlag: true, demoCount: 42}),
  onEvent: (ev) => events.push(ev),
 };
 extensions.push(fakeExt);
 t.after(() => {
  const idx = extensions.indexOf(fakeExt);
  if (idx >= 0) extensions.splice(idx, 1);
 });

 // inbound.before
 assert.deepEqual(await inboundBefore({text: 'BLOCK'}, {}), {drop: true});
 assert.deepEqual(await inboundBefore({text: 'PING'}, {}), {reply: 'PONG'});
 const modified = await inboundBefore({text: 'raw'}, {});
 assert.equal(modified?.m?.text, 'normalized');

 // inbound.commands
 assert.equal(await inboundCommand('/hello team', {space: 'private', origin: {}, sessionBase: 's', isOwner: false}), 'hi team');
 assert.equal(await inboundCommand('/admin', {space: 'private', origin: {}, sessionBase: 's', isOwner: false}), null);
 assert.equal(await inboundCommand('/admin', {space: 'private', origin: {}, sessionBase: 's', isOwner: true}), 'secret-ok');

 // outboundChecks (direct + via outboundProblems)
 assert.deepEqual(extensionOutboundChecks({}, 'contains FORBIDDEN_TOKEN', {task: null, read: []}), ['Blocked token']);
 const probs = outboundProblems({configSpace: 'private', platform: 'feishu', senderId: 'u_other', isPrivate: false}, 'hello FORBIDDEN_TOKEN');
 assert.ok(probs.includes('Blocked token'));

 // routeTask & selectHarness
 assert.deepEqual(extensionRouteTask({title: '[ops] restart worker'}, {}), {role: 'ops-triage', tier: 'fast', reason: 'tag match'});
 assert.equal(extensionSelectHarness({}, 'ops-triage', ['claude-code', 'codex']), 'codex');
 assert.equal(extensionSelectHarness({}, 'ops-triage', ['claude-code']), null);

 // runtimeFacts
 const facts = runtimeFacts();
 assert.equal(facts.demoFlag, true);
 assert.equal(facts.demoCount, 42);

 // registerTaskRole
 registerTaskRole('ops-triage', {label: 'Ops Triage', defaultEffort: 'low'});
 const foundRole = taskRoles().find(r => r.id === 'ops-triage');
 assert.ok(foundRole);
 assert.equal(foundRole.builtin, false);
 assert.equal(foundRole.meta.label, 'Ops Triage');

 // emitCoreEvent
 emitCoreEvent({type: 'task.completed', data: {id: 't1'}});
 assert.equal(events.length, 1);
 assert.equal(events[0].type, 'task.completed');
 assert.ok(events[0].ts);
});

test('example-team-portal loads cleanly via readExtension and exercises migrations/commands/checks/facts', async t => {
 setupEnv(t);
 await import('../core/store.ts');
 const {readExtension, runPluginMigrations, extensions} = await import('../core/extension-loader.ts');
 const {inboundCommand, extensionOutboundChecks, runtimeFacts} = await import('../core/extension-hooks.ts');

 const ext = await readExtension(resolve('examples/example-team-portal'));
 assert.equal(ext.name, 'example-team-portal');
 assert.equal(ext.optIn, true);
 assert.equal(runPluginMigrations(ext), 1);
 assert.equal(runPluginMigrations(ext), 0);

 extensions.push(ext);
 t.after(() => {
  const idx = extensions.indexOf(ext);
  if (idx >= 0) extensions.splice(idx, 1);
 });

 const reply1 = await inboundCommand('/portal Welcome aboard', {space: 'private', origin: {}, sessionBase: 's', isOwner: false});
 assert.match(reply1, /Saved portal announcement \(#1\)/);
 const reply2 = await inboundCommand('/portal', {space: 'private', origin: {}, sessionBase: 's', isOwner: false});
 assert.match(reply2, /1 announcement\(s\)/);

 assert.equal(extensionOutboundChecks({}, 'normal text', {task: null, read: []}).length, 0);
 assert.equal(extensionOutboundChecks({}, '[INTERNAL-DRAFT] secret', {task: null, read: []}).length, 1);

 const facts = runtimeFacts();
 assert.equal(facts.portalAnnouncements, 1);
 assert.equal(facts.portalMode, 'reference');
});
