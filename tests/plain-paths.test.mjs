// Display container paths as readable labels in chats.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-paths-'));
process.env.HERALD_PROFILE=JSON.stringify({defaultLocale:'zh-CN'});
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {plainPaths} = await import('../core/conversation/collab.ts');

test('container paths become plain words', async () => {
 const {withLocale}=await import('../core/i18n/server.ts');
 assert.equal(withLocale('en',()=>plainPaths('File: /workspace/review.md')), 'File: (workspace)');
 assert.equal(plainPaths('已存成做法页：`/library/co-a/decisions/做法.md`'), '已存成做法页：（知识库）');
 assert.equal(plainPaths('交给 `/workspace/armwork/w9/d`（分支 x）'), '交给 （工作区）（分支 x）');
 assert.equal(plainPaths('产物在 /workspace/sec/out11/：body.md'), '产物在 （工作区）：body.md');
});

test('other text is left alone', () => {
 for (const s of ['见 https://x.com/workspace/a', '全部更新记录：https://herald.example.com/cli#changelog', 'https://example.com//herald/x', 'see ~/workspace/x', '/sessions/abc', 'a/library/b', '/librarian']) assert.equal(plainPaths(s), s);
});
