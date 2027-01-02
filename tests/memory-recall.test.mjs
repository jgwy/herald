import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('retrieval and default attachment find short words and matching pages', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-memory-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db} = await import('../core/store.ts');
 t.after(() => db.close());
 db.exec('PRAGMA foreign_keys=OFF');
 const {keywords, memoryFor, memoryDirFor} = await import('../core/knowledge/memory.ts');
 const {kbWrite, kbSearch} = await import('../core/knowledge/kb.ts');
 assert.deepEqual(keywords('词来那个问题现在怎么样了'), ['词来']);
 assert.ok(keywords('东迩问的那个').includes('东迩'));
 assert.ok(!keywords('上次说的部署搞定了吗').includes('说的'));

 const space = 'co-x';
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,?,?)").run(space, 'X', 'company', new Date().toISOString());
 kbWrite({scope: space, path: 'chats/词来.md', title: '词来群档案', summary: '项目记录', tags: ['词来', 'chat:c1'], body: '源码在 Sample-Core，new-api 已停用。'});
 kbWrite({scope: space, path: 'projects/词来.md', title: '词来项目', summary: '分组与渠道', body: '分组名区分大小写。'});
 kbWrite({scope: space, path: 'projects/other.md', title: '别的项目', body: '和这个无关的部署记录。'});
 // Any term counts, more hits first: "词来 部署" no longer needs both words on one page.
 const hits = kbSearch(space, '词来 部署', 6).map(p => p.path);
 assert.ok(hits.includes('/library/co-x/projects/词来.md') && hits.includes('/library/co-x/projects/other.md'));

 const task = {id: 't1', space_id: space, mode: 'qa', title: '词来那个问题现在怎么样了', prompt: '词来那个问题现在怎么样了',
  origin: JSON.stringify({platform: 'chat', chatId: 'c1', appId: 'bot', configSpace: space})};
 const block = memoryFor(task, true);
 assert.match(block, /\/library\/co-x\/chats\/词来\.md/);
 assert.match(block, /\/library\/co-x\/projects\/词来\.md/);
 assert.match(block, /项目记录/);
 assert.doesNotMatch(block, /Sample-Core|new-api/);
 assert.equal(memoryDirFor(task), null);
});
