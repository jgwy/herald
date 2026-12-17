// Back-to-back messages from one person in one chat become one task (core/conversation/inbound.ts burstCollect).
// Owner 12-10: forwarding several messages started a task for each.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-burst-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {burstCollect} = await import('../core/conversation/inbound.ts');
const item = (command) => ({command, origin: {messageId: command}, link: () => {}, continued: null});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('messages a second apart start one task with all of them', async () => {
 const started = [];
 const start = async (items) => { started.push(items.map(i => i.command)); };
 burstCollect('app:chat:alice', item('转发 1'), start);
 await sleep(500);
 burstCollect('app:chat:alice', item('转发 2'), start);
 await sleep(500);
 burstCollect('app:chat:alice', item('帮我处理一下'), start);
 await sleep(5500);
 assert.deepEqual(started, [['转发 1', '转发 2', '帮我处理一下']]);
});

test('different people or chats are not merged', async () => {
 const started = [];
 const start = async (items) => { started.push(items.map(i => i.command)); };
 burstCollect('app:chat:alice', item('a'), start);
 burstCollect('app:chat:bob', item('b'), start);
 burstCollect('app:other:alice', item('c'), start);
 await sleep(5500);
 assert.equal(started.length, 3);
});
