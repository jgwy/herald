import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {initWorkspace,parseArgs} from '../scripts/init.mjs';

test('initWorkspace creates workspace files and directories from deploy templates', t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-init-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));

 const result = initWorkspace({dir});
 assert.equal(result.dryRun, false);
 assert.equal(result.existing.length, 0);
 assert.equal(result.created.length, 5);

 assert.ok(existsSync(join(dir, 'config', 'profile.json')));
 assert.ok(statSync(join(dir, 'config', 'library')).isDirectory());
 assert.ok(statSync(join(dir, 'extensions')).isDirectory());
 assert.ok(statSync(join(dir, 'skills')).isDirectory());
 assert.ok(existsSync(join(dir, 'skills', 'manifest.json')));

 assert.equal(
  readFileSync(join(dir, 'config', 'profile.json'), 'utf8'),
  readFileSync('deploy/profile.example.json', 'utf8'),
 );
 assert.equal(
  readFileSync(join(dir, 'skills', 'manifest.json'), 'utf8'),
  readFileSync('deploy/skills-manifest.example.json', 'utf8'),
 );
});

test('initWorkspace is idempotent and never overwrites customized files', t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-init-idem-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));

 initWorkspace({dir});
 const customProfile = '{"agent":{"name":"CustomBot"},"owner":{"name":"Sam"}}\n';
 const customManifest = '{"skills":["custom-pack"]}\n';
 writeFileSync(join(dir, 'config', 'profile.json'), customProfile);
 writeFileSync(join(dir, 'skills', 'manifest.json'), customManifest);

 const second = initWorkspace({dir});
 assert.equal(second.created.length, 0);
 assert.equal(second.existing.length, 5);
 assert.equal(readFileSync(join(dir, 'config', 'profile.json'), 'utf8'), customProfile);
 assert.equal(readFileSync(join(dir, 'skills', 'manifest.json'), 'utf8'), customManifest);
});

test('initWorkspace --dry-run creates nothing on disk', t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-init-dry-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));

 const result = initWorkspace({dir, dryRun: true});
 assert.equal(result.dryRun, true);
 assert.equal(result.created.length, 5);
 assert.equal(existsSync(join(dir, 'config')), false);
 assert.equal(existsSync(join(dir, 'extensions')), false);
 assert.equal(existsSync(join(dir, 'skills')), false);

 const output = execFileSync(process.execPath, ['scripts/init.mjs', '--dir', dir, '--dry-run'], {encoding: 'utf8'});
 assert.match(output, /dry run/i);
 assert.match(output, /config\/profile\.json/);
 assert.equal(existsSync(join(dir, 'config')), false);
 assert.equal(existsSync(join(dir, 'extensions')), false);
 assert.equal(existsSync(join(dir, 'skills')), false);
});

test('initWorkspace --instance initializes HERALD_DATA layout', t => {
 const data = mkdtempSync(join(tmpdir(), 'herald-init-inst-'));
 t.after(() => rmSync(data, {recursive: true, force: true}));

 const result = initWorkspace({instance: true, env: {...process.env, HERALD_DATA: data, HERALD_CONFIG: ''}});
 assert.equal(result.created.length, 5);
 assert.ok(existsSync(join(data, 'config', 'profile.json')));
 assert.ok(statSync(join(data, 'config', 'library')).isDirectory());
 assert.ok(statSync(join(data, 'extensions')).isDirectory());
 assert.ok(statSync(join(data, 'skills')).isDirectory());
 assert.ok(existsSync(join(data, 'skills', 'manifest.json')));
});

test('initializer keeps templates separate from the destination and catches ambiguous flags',t=>{
 const dir=mkdtempSync(join(tmpdir(),'workspace-target-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'deploy'));
 writeFileSync(join(dir,'deploy','profile.example.json'),'unrelated template');
 assert.throws(()=>parseArgs(['--dir','--dry-run']),/requires a path/);
 assert.throws(()=>initWorkspace({dir,instance:true}),/Choose/);
 initWorkspace({dir});
 assert.equal(readFileSync(join(dir,'config','profile.json'),'utf8'),readFileSync('deploy/profile.example.json','utf8'));
});

test('instance init and installation agree on an external profile and preserve existing customizations',t=>{
 const dir=mkdtempSync(join(tmpdir(),'workspace-instance-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const env={HERALD_DATA:join(dir,'data'),HERALD_SKILLS:join(dir,'packs')};
 const {paths}=initWorkspace({instance:true,env});
 assert.ok(existsSync(join(env.HERALD_SKILLS,'manifest.json')));
 assert.equal(existsSync(join(env.HERALD_DATA,'skills')),false);
 const saved=execFileSync(process.execPath,['deploy/instance.mjs'],{
  encoding:'utf8',env:{...env,HERALD_ETC_DIR:join(dir,'etc'),HERALD_APP_DIR:join(dir,'app')},
 });
 assert.ok(saved.includes('HERALD_CONFIG='+paths.profilePath+'\n'));
 assert.ok(saved.includes('HERALD_SKILLS='+paths.skillsDir+'\n'));
 writeFileSync(paths.profilePath,'{"port":19200}');
 assert.equal(initWorkspace({instance:true,env}).created.length,0);
 assert.equal(readFileSync(paths.profilePath,'utf8'),'{"port":19200}');
});

test('channels/cli/site.ts resolves built-in changelog when config/ is absent and honors configDir overrides', t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-changelog-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 const data = join(dir, 'data');
 const key = join(dir, 'master.key');
 const missingConfigDir = join(dir, 'missing-config');
 const overrideConfigDir = join(dir, 'override-config');
 const builtinDir = join(dir, 'builtin');
 mkdirSync(data, {recursive: true});
 mkdirSync(overrideConfigDir, {recursive: true});
 mkdirSync(builtinDir, {recursive: true});
 writeFileSync(key, Buffer.alloc(32, 7));

 writeFileSync(join(builtinDir, 'changelog.md'), '## 0.2.3 · 2026-12-31\n- Built-in English entry\n');
 writeFileSync(join(builtinDir, 'changelog.zh-CN.md'), '## 0.2.3 · 2026-12-31\n- Built-in Chinese entry\n');
 writeFileSync(join(overrideConfigDir, 'cli-changelog.md'), '## 9.9.9 · 2027-01-01\n- Custom override entry\n');
 writeFileSync(join(overrideConfigDir, 'cli-changelog.zh-CN.md'), '## 9.9.9 · 2027-01-01\n- Custom localized entry\n');

 const probe = `
  import {db} from './core/store.ts';
  import {releases, resolveChangelogFile} from './channels/cli/site.ts';
  const out = {
   fallbackEn: resolveChangelogFile({configDir: process.env.TEST_MISSING, locale: 'en', builtinDir: process.env.TEST_BUILTIN}),
   fallbackZh: resolveChangelogFile({configDir: process.env.TEST_MISSING, locale: 'zh-CN', builtinDir: process.env.TEST_BUILTIN}),
   overrideEn: resolveChangelogFile({configDir: process.env.TEST_OVERRIDE, locale: 'en', builtinDir: process.env.TEST_BUILTIN}),
   overrideZh: resolveChangelogFile({configDir: process.env.TEST_OVERRIDE, locale: 'zh-CN', builtinDir: process.env.TEST_BUILTIN}),
   releases: releases(),
  };
  console.log(JSON.stringify(out));
  db.close();
 `;

 const envBase = {
  ...process.env,
  HERALD_DATA: data,
  HERALD_KEY: key,
  TEST_MISSING: missingConfigDir,
  TEST_OVERRIDE: overrideConfigDir,
  TEST_BUILTIN: builtinDir,
 };

 const noConfigOut = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
  env: {...envBase, HERALD_CONFIG: join(missingConfigDir, 'profile.json')},
  encoding: 'utf8',
 }).trim().split('\n').at(-1));

 assert.equal(noConfigOut.fallbackEn, join(builtinDir, 'changelog.md'));
 assert.equal(noConfigOut.fallbackZh, join(builtinDir, 'changelog.zh-CN.md'));
 assert.equal(noConfigOut.overrideEn, join(overrideConfigDir, 'cli-changelog.md'));
 assert.equal(noConfigOut.overrideZh, join(overrideConfigDir, 'cli-changelog.zh-CN.md'));
 assert.ok(Array.isArray(noConfigOut.releases));

 const overrideOut = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
  env: {...envBase, HERALD_CONFIG: join(overrideConfigDir, 'profile.json')},
  encoding: 'utf8',
 }).trim().split('\n').at(-1));

 assert.equal(overrideOut.releases.length, 1);
 assert.equal(overrideOut.releases[0].version, '9.9.9');
});

test('init and fetch share the instance catalog without publishing to other instances', t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-catalog-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 // Emulate the pinned checkout locally. No repositories or network are needed.
 writeFileSync(join(dir, 'git'), `#!/bin/sh
if [ "$1" = checkout ]; then
 mkdir -p skills/isolated-pack
 echo '# isolated' > skills/isolated-pack/SKILL.md
fi
`, {mode: 0o755});
 const run = (env, script, ...args) => execFileSync('/bin/sh',
  ['-c', 'umask 077; exec "$@"', 'sh', process.execPath, script, ...args],
  {encoding: 'utf8', env: {PATH: dir + ':/usr/bin:/bin', ...env}});
 const manifest = JSON.stringify({source: 'local', commit: '1'.repeat(40), skills: ['isolated-pack']});
 const data = join(dir, 'data');
 const env = {HERALD_DATA: data};
 run(env, 'scripts/init.mjs', '--instance');
 const catalog = join(data, 'skills');
 writeFileSync(join(catalog, 'manifest.json'), manifest);
 run(env, 'scripts/fetch-skills', 'isolated-pack');
 assert.equal(statSync(catalog).mode & 0o777, 0o755);
 assert.equal(statSync(join(catalog, 'isolated-pack')).mode & 0o777, 0o755);
 assert.equal(statSync(join(catalog, 'isolated-pack/SKILL.md')).mode & 0o777, 0o644);
 assert.equal(existsSync('skills/isolated-pack'), false);

 const custom = join(dir, 'custom');
 const etc = join(dir, 'etc');
 mkdirSync(custom, {mode: 0o700});
 mkdirSync(etc);
 writeFileSync(join(etc, 'instance.env'), 'HERALD_DATA=' + join(dir, 'other') + '\nHERALD_SKILLS=' + custom + '\n');
 const saved = {HERALD_ETC_DIR: etc, HERALD_CONFIG: join(dir, 'other/config/profile.json')};
 run(saved, 'scripts/init.mjs', '--instance');
 assert.ok(existsSync(join(custom, 'manifest.json')));
 assert.equal(existsSync(join(dir, 'other/skills')), false);
 writeFileSync(join(custom, 'manifest.json'), manifest);
 run(saved, 'scripts/fetch-skills', '--instance', 'isolated-pack');
 assert.ok(existsSync(join(custom, 'isolated-pack/SKILL.md')));
 assert.equal(statSync(custom).mode & 0o777, 0o700);
});
