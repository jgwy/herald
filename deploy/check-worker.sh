#!/usr/bin/env bash
# Run a local worker image in a disposable sandbox without any host mounts.
set -euo pipefail
if [[ $# != 1 || -z $1 || $1 == -* ]]; then
  echo "Usage: $0 <local-worker-image>" >&2
  exit 2
fi
cd "$(dirname "$0")/.."

docker run --pull=never --rm --init -i --network none --read-only \
  --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit 256 --memory 1g --cpus 2 \
  --tmpfs /tmp:rw,nosuid,size=64m \
  --tmpfs /session:rw,nosuid,size=16m,uid=10001,gid=10001,mode=0700 \
  "$1" --input-type=commonjs - "$(cat .nvmrc)" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');

assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
const status = fs.readFileSync('/proc/self/status', 'utf8');
assert.match(status, /^CapEff:\s+0+$/m);
assert.match(status, /^NoNewPrivs:\s+1$/m);
assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(line => line.split(' '));
const root = mounts.find(fields => fields[4] === '/');
assert.ok(root[5].split(',').includes('ro'), 'Root filesystem must be read-only');
for (const dir of ['/tmp', '/session']) {
  const mount = mounts.find(fields => fields[4] === dir);
  assert.equal(mount[mount.indexOf('-') + 1], 'tmpfs');
  const file = dir + '/worker-check';
  fs.writeFileSync(file, 'ok', {flag: 'wx'});
  assert.equal(fs.readFileSync(file, 'utf8'), 'ok');
}
console.log('Sandbox: non-root, no capabilities, loopback only, read-only root and writable scratch');

assert.equal(process.versions.node, process.argv[2].replace(/^v/, ''));
assert.equal(process.cwd(), '/workspace');
assert.equal(fs.realpathSync('/mnt/data'), '/workspace');
assert.ok(fs.statSync('/mnt/skills/public').isDirectory());
for (const bin of ['/usr/local/bin/herald-tool','/opt/worker/node_modules/.bin/pi',
  '/opt/worker/node_modules/.bin/opencode','/opt/worker/node_modules/@larksuite/cli/bin/lark-cli']) {
  fs.accessSync(bin, fs.constants.X_OK);
}
for(const path of ['/opt/worker/core','/opt/worker/prompts']) fs.accessSync(path,fs.constants.X_OK);
for(const path of ['/opt/worker/core/profile.mjs','/opt/worker/prompts/index.mjs']) fs.accessSync(path,fs.constants.R_OK);
assert.match(execFileSync('/usr/local/bin/herald-tool', ['help'], {encoding: 'utf8'}), /herald-tool skills/);
execFileSync('git', ['--version']);
execFileSync('uv', ['--version']);
execFileSync('python3', ['-B', '-c', 'import numpy, openpyxl; from PIL import Image; Image.new("RGB",(1,1)).save("/tmp/sample.png")']);
require('docx');
require('pptxgenjs');
require('sharp')('/tmp/sample.png').metadata().then(({width, height}) => {
  assert.deepEqual([width, height], [1, 1]);
  console.log('Worker runtime: Node ' + process.version + ' on ' + process.arch + ', CLI tools and document libraries');
});
JS
