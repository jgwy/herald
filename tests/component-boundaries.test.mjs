import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import test from 'node:test';

const script = ['scripts/check-boundaries.mjs', 'scripts/herald-neutral/scripts/check-boundaries.mjs']
  .map(file => resolve(import.meta.dirname, '..', file)).find(existsSync);

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'component-check-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  function write(file, source) {
    mkdirSync(dirname(join(cwd, file)), {recursive:true});
    writeFileSync(join(cwd, file), source);
  }
  const run = () => spawnSync(process.execPath, [script], {
    cwd, encoding:'utf8', env:{...process.env, GITHUB_ACTIONS:''},
  });
  return {write, run};
}

test('component checks allow public entry points, peer files and quoted examples', t => {
  const {write, run} = fixture(t);
  write('extensions/stats/index.ts', [
    "import type {Worker} from '../../core/sdk.ts';",
    "export * from './lib/tool.ts';",
    "const example = \"import '../../core/private.ts'\";",
    "/* export * from '../../core/store.ts'; */",
    "const service = import('@herald/sdk/tasks');",
    "import '#herald/sdk';",
  ].join('\n'));
  write('extensions/stats/web/components/panel.tsx', "import '../../../../web/sdk'; import '@herald/sdk/web';");
  write('harnesses/engine/driver.mjs', "import '../../core/sdk-base.ts';");
  write('channels/cli/index.ts', "import '../../core/store.ts';");
  write('extensions/stats/tests/suite.ts', "import '../../../core/store.ts';");
  const {status,stdout,stderr} = run();
  assert.equal(status,0,stderr);
  assert.match(stdout,/4 files, 0 violations/);
});

test('component diagnostics include syntax errors, indirect imports and exact line numbers', t => {
  const {write, run} = fixture(t);
  write('examples/sample/index.ts', [
    '// 示例', "export * from '../../core/store.ts';",
    "type X = import('../../channels/cli/server.ts').X;",
    "await import('../../web/' + 'private.ts');",
    "import '../../core/sdk.ts.bak';",
  ].join('\n'));
  write('extensions/sample/web/features/card.tsx', [
    "import {x} from '@herald/sdk';", "import('../../../../core/secret.ts');",
    "export {y} from '../../../../web/private.ts';",
  ].join('\n'));
  write('harnesses/other/run.cjs', "require('../../prompts/tools.mjs');");
  write('channels/sample/index.ts', 'export {');
  const {status,stdout,stderr} = run();
  assert.equal(status,1,stderr);
  assert.match(stdout,/4 files, 9 violations/);
  assert.match(stderr,/examples\/sample\/index.ts:2:15 .*store.ts/);
  assert.match(stderr,/extensions\/sample\/web\/features\/card.tsx:3:/);
  assert.match(stderr,/channels\/sample\/index.ts:1:/);
});
