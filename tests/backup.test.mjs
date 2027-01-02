import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createCipheriv, randomBytes, scryptSync} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import fastify from 'fastify';
import {backupFiles} from '../core/tasks/backup-files.ts';

function put(path, contents) {
 mkdirSync(dirname(path), {recursive: true});
 writeFileSync(path, contents);
}

const passphrase = 'synthetic backup password';
function decrypt(file, destination, password = passphrase) {
 return spawnSync(process.execPath, ['deploy/decrypt-backup.mjs', file, destination], {input: password + '\n', encoding: 'utf8'});
}

test('dashboard export restores knowledge, an installed SDK extension and its data', async t => {
 const tmp = mkdtempSync(join(tmpdir(), 'herald-backup-test-'));
 const data = join(tmp, 'source');
 process.env.HERALD_DATA = data;
 process.env.HERALD_KEY = join(tmp, 'key');
 process.env.HERALD_PROFILE = JSON.stringify({extensions: []});
 delete process.env.HERALD_EXTENSIONS;
 put(process.env.HERALD_KEY, randomBytes(32));
 t.after(() => rmSync(tmp, {recursive: true, force: true}));
 const {db} = await import('../core/store.ts');
 t.after(() => db.close());
 const {pruneSnapshots}=await import('../core/tasks/snapshot.ts');
 const copies=join(tmp,'rotation');
 put(join(copies,'daily-01.tar.gz'),'complete');
 for(let i=1;i<=9;i++) put(join(copies,'daily-0'+i+'.sqlite'),'copy');
 put(join(copies,'daily-08.tar.gz.partial'),'incomplete');
 assert.deepEqual(pruneSnapshots(copies,'daily-09'),['daily-01.tar.gz']);
 assert.ok(existsSync(join(copies,'daily-01.sqlite')));
 assert.ok(existsSync(join(copies,'daily-01.tar.gz')));
 assert.ok(existsSync(join(copies,'daily-09.sqlite')));
 assert.equal(readdirSync(copies).length,8);
 put(join(copies,'daily-09.tar.gz'),'new complete');
 put(join(copies,'daily-10.sqlite'),'copy');
 pruneSnapshots(copies,'daily-10');
 assert.ok(!existsSync(join(copies,'daily-01.tar.gz')));
 assert.ok(!existsSync(join(copies,'daily-01.sqlite')));
 assert.ok(existsSync(join(copies,'daily-09.sqlite')));
 assert.ok(existsSync(join(copies,'daily-09.tar.gz')));
 const {kbSync} = await import('../core/knowledge/kb.ts');
 const {fingerprint, installedExtensions, saveInstalled} = await import('../core/ext-store.ts');
 const {loadExtensions, readExtension, swapExtension, dataDirs} = await import('../core/extensions.ts');
 const {backupRoutes} = await import('../core/api/backup.ts');

 const page = 'library/shared/procedure.md', attachment = 'library/shared/assets/file.bin';
 put(join(data, page), '# Procedure\n\nA synthetic restored procedure.\n');
 put(join(data, attachment), Buffer.from([0, 1, 255]));
 kbSync();
 const stage = join(tmp, 'draft');
 put(join(stage, 'index.ts'), "import {defineExtension} from '../../core/sdk.ts'; export default defineExtension({dataDirs:['demo-data']});");
 put(join(stage, 'extension.json'), JSON.stringify({name: 'demo', version: '1.0.0', description: 'Test extension'}));
 const digest = fingerprint(stage), folder = join('ext', digest.slice(0, 12), 'demo');
 mkdirSync(dirname(join(data, folder)), {recursive: true});
 renameSync(stage, join(data, folder));
 symlinkSync(resolve('core'), join(data, 'ext/core'));
 put(join(data, 'extensions-installed.json'), JSON.stringify({demo: {version: '1.0.0', sha256: digest, installed: '2026-12-01'}}));
 await loadExtensions();
 put(join(data, 'demo-data/record'), 'record');
 // This extension declares a business directory inside control/. Only its persisted declaration
 // can include the directory once the extension is disabled and unloaded.
 const shelved = join(tmp, 'shelved');
 put(join(shelved, 'index.ts'), "export default {dataDirs:['control/shelved-data']};");
 put(join(shelved, 'extension.json'), JSON.stringify({name: 'shelved', version: '1.0.0', description: 'Offline extension'}));
 const shelvedHash = fingerprint(shelved), shelvedDir = join(data, 'ext', shelvedHash.slice(0, 12), 'shelved');
 mkdirSync(dirname(shelvedDir), {recursive: true});
 renameSync(shelved, shelvedDir);
 await swapExtension('shelved', await readExtension(shelvedDir));
 await swapExtension('shelved', null);
 saveInstalled({...installedExtensions(),
  shelved: {version: '1.0.0', sha256: shelvedHash, installed: '2026-12-01', off: 'disabled'},
  legacy: {version: '1.0.0', sha256: 'abcd', installed: '2026-10-01', off: 'disabled before upgrade'},
 });
 put(join(data, 'control/shelved-data/record'), 'still needed');
 put(join(data, 'legacy-data/record'), 'historical files');
 put(join(data, 'snapshots/previous'), 'old archive');
 put(join(data, 'control/session.tmp'), 'runtime state');
 put(join(data, '.staging/test'), 'scratch');
 const localPaths = backupFiles(data, dataDirs());
 assert(localPaths.includes('control/shelved-data'));
 assert(!localPaths.includes('legacy-data'));
 put(join(data, 'owntools/demo/tool.json'), '{}');
 put(join(data, 'secrets/github-token'), 'synthetic');
 put(join(data, 'control/guest-forwards.json'), '[]');
 assert(!backupFiles(data, []).includes('secrets'));

 const app = fastify();
 const {setActor} = await import('../core/auth/guard.ts');
 app.addHook('onRequest', async (req) => {
  setActor(req, {userId: 'owner', displayName: 'owner', role: 'owner', spaces: [], isOwner: true});
 });
 t.after(() => app.close());
 backupRoutes(app);
 const response = await app.inject({method: 'POST', url: '/api/backup/export', payload: {passphrase}});
 assert.equal(response.statusCode, 200);
 assert.equal(response.headers['x-backup-format-version'],'0.0.1');
 assert.equal(response.headers['x-database-schema-version'],'0.0.1');
 const encrypted = join(tmp, 'backup.enc'), destination = join(tmp, 'decrypted');
 put(encrypted, response.rawPayload);
 const result = decrypt(encrypted, destination);
 assert.equal(result.status, 0, result.stderr);
 const restored = join(tmp, 'restored');
 mkdirSync(restored);
 execFileSync('tar', ['-xzf', join(destination, 'backup.tar.gz'), '-C', restored]);
 for (const path of [page, attachment, 'extensions-installed.json', 'owntools/demo/tool.json', 'demo-data/record', 'secrets/github-token', 'control/guest-forwards.json']) {
  assert.deepEqual(readFileSync(join(restored, path)), readFileSync(join(data, path)), path);
 }
 assert(existsSync(join(restored, 'library/.git/HEAD')));
 assert.deepEqual(readFileSync(join(restored, 'master.key')), readFileSync(process.env.HERALD_KEY));
 assert(lstatSync(join(restored, 'ext/core')).isSymbolicLink());
 assert.equal(readlinkSync(join(restored, 'ext/core')), resolve('core'));
 assert.equal(fingerprint(join(restored, folder)), digest);
 for (const path of ['control/shelved-data/record', 'legacy-data/record']) assert.equal(readFileSync(join(restored, path), 'utf8'), readFileSync(join(data, path), 'utf8'));
 for (const path of ['snapshots/previous', 'control/session.tmp', '.staging/test']) assert(!existsSync(join(restored, path)), path);
 renameSync(join(restored, 'herald.sqlite'), join(restored, 'control/herald.sqlite'));
 // Fresh process, restored database and key. Exercise the same two initializers as startup.
 execFileSync(process.execPath, ['--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import {db} from './core/store.ts';
  import {kbSync} from './core/knowledge/kb.ts';
  import {loadExtensions, dataDirs} from './core/extensions.ts';
  kbSync();
  assert.match(db.prepare('SELECT body FROM documents WHERE path=?').get('shared/procedure.md').body, /synthetic restored procedure/);
  assert.deepEqual((await loadExtensions()).map(e => e.name), ['demo']);
  assert(dataDirs().includes('control/shelved-data'));
  db.close();
 `], {env: {...process.env, HERALD_DATA: restored, HERALD_KEY: join(restored, 'master.key')}});
 const mismatch = decrypt(encrypted, join(tmp, 'wrong-password'), 'wrong');
 assert.notEqual(mismatch.status, 0);
 assert(!existsSync(join(tmp, 'wrong-password')));
 const damaged = Buffer.from(response.rawPayload);
 damaged[damaged.length - 1] ^= 1;
 put(encrypted, damaged);
 assert.notEqual(decrypt(encrypted, join(tmp, 'damaged')).status, 0);
 assert(!existsSync(join(tmp, 'damaged')));
 assert.notEqual(decrypt(encrypted, destination).status, 0);
 assert(existsSync(join(destination, 'backup.tar.gz')));
});

test('decrypt accepts a legacy HERALD01 archive with its original member list', t => {
 const tmp = mkdtempSync(join(tmpdir(), 'herald-backup-legacy-'));
 t.after(() => rmSync(tmp, {recursive: true, force: true}));
 put(join(tmp, 'herald.sqlite'), 'legacy fixture');
 const bytes = execFileSync('tar', ['-czf', '-', '-C', tmp, 'herald.sqlite']);
 const salt = randomBytes(16), iv = randomBytes(12);
 const cipher = createCipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv);
 const encrypted = join(tmp, 'old.enc'), target = join(tmp, 'plain');
 put(encrypted, Buffer.concat([Buffer.from('HERALD01'), salt, iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]));
 const result = decrypt(encrypted, target);
 assert.equal(result.status, 0, result.stderr);
 assert.deepEqual(readFileSync(join(target, 'backup.tar.gz')), bytes);
});
