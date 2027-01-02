import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import test from 'node:test';
import {instanceConfig} from '../core/instance.ts';

test('local worker names cannot be mistaken for another engine during recovery', () => {
 for (const tag of ['hw-west--tenant','hw-west-'])
  assert.throws(() => instanceConfig({HERALD_INSTANCE:tag}), /routing prefix/);
 assert.equal(instanceConfig({HERALD_INSTANCE:'hw-west'}).prefix,'hw-west');
});

test('default deployment retains existing storage and networking', () => {
 const c = instanceConfig({});
 assert.equal(c.data, '/srv/herald');
 assert.equal(c.key, '/etc/herald/master.key');
 assert.equal(c.netInternal, 'herald-internal');
 assert.equal(c.brokerURL, 'http://172.30.77.1:18761');
 assert.equal(c.proxyGuest, '172.30.78.60');
});

test('installer, egress, runtime and safe restart use one named deployment', t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-instance-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 const app = join(dir, 'app'), etc = join(dir, 'etc'), data = join(dir, 'data');
 mkdirSync(join(app, 'deploy'), {recursive: true});
 copyFileSync('deploy/compile-cache.mjs',join(app,'deploy','compile-cache.mjs'));
 writeFileSync(join(app, 'deploy', 'profile.example.json'), '{"network":{"ownerWrite":true}}');
 const bin = join(dir, 'bin');
 mkdirSync(bin);
 // Do not contact Docker or systemd or change ownership. Keep proxy credentials out of the log.
 for (const name of ['docker', 'chown', 'sleep', 'systemctl', 'sqlite3']) {
  writeFileSync(join(bin, name), `#!/bin/bash
case "${name} $*" in
  'chown '*|'sleep '*) exit 0 ;;
  'sqlite3 '*) echo 0; exit 0 ;;
  'systemctl show '*) echo process; exit 0 ;;
  'docker network inspect '*) exit 1 ;;
esac
for arg in "$@"; do
  case "$arg" in EGRESS_PROXYAUTH=*) continue ;; esac
  printf '%s ' "$arg" >> "$CALLS"
done
echo >> "$CALLS"
`, {mode: 0o755});
 }
 const env = {
  PATH: bin + ':' + process.env.PATH, CALLS: join(dir, 'calls'),
  HERALD_INSTANCE: 'team.two', HERALD_ETC_DIR: etc,
 };
 const run = (file, extra = {}) => execFileSync('bash', [file], {env: {...env, ...extra}, encoding: 'utf8'});
 const output = run('deploy/install.sh', {
  HERALD_APP_DIR: app, HERALD_SYSTEMD_DIR: dir, HERALD_DATA: data,
  HERALD_LOW_MEMORY:'1', HERALD_PORT: '23123', HERALD_SERVICE: 'team-service',
  HERALD_SUBNET_INTERNAL: '172.24.35.0/24', HERALD_SUBNET_GUEST: '172.24.36.0/24',
  HERALD_NET_INTERNAL: 'isolated', HERALD_BROKER_PORT: '23567', HERALD_EGRESS_OWNER_IP: '172.24.35.70',
 });
 assert.match(output, /23123/);
 assert.ok(existsSync(join(app, 'config', 'profile.json')));
 assert.ok(existsSync(join(app, 'config', 'library')));
 assert.ok(existsSync(join(data, 'extensions')));
 assert.ok(existsSync(join(data, 'skills')));
 const unit = readFileSync(join(dir, 'team-service.service'), 'utf8');
 for (const part of ['WorkingDirectory=' + app, app + '/core/main.ts', 'ReadWritePaths=' + data, etc + '/master.key', etc + '/instance.env']) {
  assert.ok(unit.includes(part), part);
 }
 assert.match(unit,/--optimize-for-size --max-semi-space-size=2/);
 const saved = parseEnv(readFileSync(join(etc, 'instance.env'), 'utf8'));
 const key=readFileSync(saved.HERALD_KEY);
 assert.equal(key.length,32);
 const alternate=join(etc,'profile.json');
 run('deploy/install.sh',{HERALD_CONFIG:alternate,HERALD_SYSTEMD_DIR:dir});
 assert.equal(statSync(etc).mode & 0o077,0);
 assert.equal(statSync(alternate).mode & 0o077,0);
 assert.deepEqual(readFileSync(saved.HERALD_KEY),key);
 const result = execFileSync(process.execPath, [...unitFlags(unit),'--input-type=module', '-e', `
  import {instance} from './core/instance.ts';
  import {db, root, instanceShmDir} from './core/store.ts';
  import {HERALD_PORT, profile} from './core/profile.mjs';
  import {brokerURL, TASK_LABEL, egressArgs} from './core/tasks/scheduler.ts';
  import {OWNER_EGRESS} from './core/container/egress.ts';
  console.log(JSON.stringify([root, HERALD_PORT, profile.publicUrl, brokerURL, instance.guestBrokerURL,
   instance.netInternal, instance.netGuest, TASK_LABEL, OWNER_EGRESS, instanceShmDir('lark'), egressArgs(), egressArgs(true)]));
  db.close();
 `], {env: {...env, ...saved}, encoding: 'utf8'});
 const values = JSON.parse(result.trim().split('\n').at(-1));
 assert.deepEqual(values.slice(0, 10), [data, 23123, 'http://127.0.0.1:23123',
  'http://172.24.35.1:23567', 'http://172.24.36.1:23567', 'isolated', 'team.two-guest',
  'team.two.task', '172.24.35.70:8080', '/dev/shm/herald-team.two-lark']);
 assert.ok(values[10].includes('HTTPS_PROXY=http://172.24.35.60:8080'));
 assert.ok(values[11].includes('HTTPS_PROXY=http://172.24.36.60:8080'));
 run('deploy/egress/run.sh');
 assert.ok(readFileSync(env.CALLS,'utf8').includes('--gateway 172.24.35.1 isolated'));
 assert.match(readFileSync(env.CALLS,'utf8'),/--name team.two-egress-rw /);
 writeFileSync(alternate,'{"network":{"serverWriteProxy":false,"ownerWrite":true}}');
 writeFileSync(env.CALLS,'');
 run('deploy/egress/run.sh');
 const next=readFileSync(env.CALLS,'utf8');
 assert.doesNotMatch(next,/--name team.two-egress-rw /);
 assert.match(next,/io.herald.egress=team.two:read/);
 assert.match(next,/io.herald.egress=team.two:owner/);
 run('deploy/restart-safe.sh');
 const calls = readFileSync(env.CALLS, 'utf8');
 for (const part of ['name=isolated,ip=172.24.35.70', 'HERALD_INSTANCE=team.two',
   '--filter network=isolated', 'restart team-service']) assert.ok(calls.includes(part), part);
});

function unitFlags(unit){
 const argv=unit.match(/^ExecStart=(.+)$/m)[1].split(' ');
 assert.equal(argv.shift(),'/usr/local/bin/node');
 assert.ok(argv.pop().endsWith('/core/main.ts'));
 return argv;
}

test('generated startup flags enable a private compile cache only in low-memory mode', t=>{
 const dir=mkdtempSync(join(tmpdir(),'control-compile-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const read=(name,mode,extra={})=>{
  const env={HERALD_DATA:join(dir,name),HERALD_ETC_DIR:join(dir,'etc'),HERALD_LOW_MEMORY:mode,...extra};
  const unit=execFileSync(process.execPath,['deploy/instance.mjs','unit'],{env,encoding:'utf8'});
  return execFileSync(process.execPath,[
   ...unitFlags(unit),'--input-type=module','-e',
   "import {getCompileCacheDir} from 'node:module';console.log(getCompileCacheDir()||'off')",
  ],{encoding:'utf8',env,stdio:['ignore','pipe','pipe']}).trim();
 };
 assert.equal(read('default','0'),'off');
 assert.equal(read('disabled','1',{NODE_DISABLE_COMPILE_CACHE:'1'}),'off');
 assert.equal(existsSync(join(dir,'disabled','control')),false);
 mkdirSync(join(dir,'blocked','control'),{recursive:true});
 writeFileSync(join(dir,'blocked','control','compile-cache'),'existing');
 assert.equal(read('blocked','1'),'off');
 for(const name of ['one','two']){
  const path=read(name,'1');
  assert.ok(path.startsWith(join(dir,name,'control','compile-cache')+'/'),path);
  assert.equal(statSync(join(dir,name,'control')).mode&0o077,0);
  assert.equal(statSync(join(dir,name,'control','compile-cache')).mode&0o077,0);
  assert.equal(read(name,'1'),path);
 }
});

test('worker helper runs from a clean image layout without task mounts', t => {
 const worker = mkdtempSync(join(tmpdir(), 'herald-worker-'));
 t.after(() => rmSync(worker, {recursive: true, force: true}));
 mkdirSync(join(worker, 'core'));
 for (const file of ['Dockerfile', 'Dockerfile.update']) {
  const recipe = readFileSync(join('deploy/worker', file), 'utf8');
  assert.match(recipe, /^RUN chmod 755 core prompts && chmod 644 core\/profile\.mjs/m);
  assert.match(recipe, /^COPY core\/profile\.mjs \.\/core\/profile\.mjs$/m);
 }
 copyFileSync('core/profile.mjs', join(worker, 'core/profile.mjs'));
 copyFileSync('deploy/worker/herald-tool.mjs', join(worker, 'herald-tool.mjs'));
 const help = execFileSync(process.execPath, ['herald-tool.mjs', '--help'], {
  cwd: worker, env: {HERALD_PROFILE: '{}'}, encoding: 'utf8',
 });
 assert.match(help, /herald-tool skills/);
});
