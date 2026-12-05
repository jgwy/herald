import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-fences-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');
test.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });

// A task started by an outside service's webhook reaches only the broker routes and tools on its allowlist.
test('a webhook task is fenced to its allowlist', async () => {
 const {hookBlock} = await import('../core/access/hook.ts');
 const {hookOrigin} = await import('../core/access/who.ts');
 const t = {id: 'h1', space_id: 'private', origin: JSON.stringify(hookOrigin('acme', {id: 'svc'}, 'ev1'))};
 assert.equal(hookBlock(t, '/result', {}), null);
 assert.equal(hookBlock(t, '/tool', {tool: 'guide'}), null);
 assert.ok(hookBlock(t, '/tool', {tool: 'owner-config'}));
 assert.ok(hookBlock(t, '/send', {text: 'hi'}));
 assert.ok(hookBlock(t, '/knowledge/write', {}));
 assert.ok(hookBlock(t, '/%73end', {}));
 // Any other task is not fenced here.
 assert.equal(hookBlock({id: 'o1', origin: JSON.stringify({platform: 'dashboard'})}, '/send', {}), null);
});

// Files a task names are read only from inside its own folders: no "..", no symlink out (Linux: needs /proc).
test('file reads stay inside the task folders', {skip: !existsSync('/proc/self/fd')}, async () => {
 const {readFileIn} = await import('../core/container/files.ts');
 const root = join(dir, 'ws'); mkdirSync(root);
 writeFileSync(join(root, 'ok.txt'), 'ok');
 writeFileSync(join(dir, 'secret.txt'), 'secret');
 symlinkSync(join(dir, 'secret.txt'), join(root, 'link.txt'));
 assert.equal(String(readFileIn([root], join(root, 'ok.txt'))), 'ok');
 assert.throws(() => readFileIn([root], join(root, '..', 'secret.txt')));
 assert.throws(() => readFileIn([root], join(root, 'link.txt')));
});
