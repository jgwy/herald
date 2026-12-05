import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

// Feishu links everything up to the next space: a URL followed directly by Chinese text links the text too.
test('a URL followed directly by non-ASCII text gets a space; code and spaced URLs stay', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-url-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db} = await import('../core/store.ts');
 t.after(() => db.close());
 const {spaceAfterUrls} = await import('../core/conversation/collab.ts');
 assert.equal(spaceAfterUrls('新增公开说明页 https://x.com/cli：安装、入门'), '新增公开说明页 https://x.com/cli ：安装、入门');
 assert.equal(spaceAfterUrls('看这里https://x.com/a?b=1&c=2后面的字'), '看这里https://x.com/a?b=1&c=2 后面的字');
 assert.equal(spaceAfterUrls('全部：https://x.com/cli#changelog（终端里）'), '全部：https://x.com/cli#changelog （终端里）');
 assert.equal(spaceAfterUrls('已有空格 https://x.com/a 的不变，结尾 https://x.com/b'), '已有空格 https://x.com/a 的不变，结尾 https://x.com/b');
 assert.equal(spaceAfterUrls('[文档](https://x.com/d)说明'), '[文档](https://x.com/d)说明');
 assert.equal(spaceAfterUrls('代码 `curl https://x.com/a中` 和\n```\nhttps://x.com/b中\n```'), '代码 `curl https://x.com/a中` 和\n```\nhttps://x.com/b中\n```');
});
