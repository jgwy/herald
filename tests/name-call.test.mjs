import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test('the owner calling the agent by name is heard; others naming him still are', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-names-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db, setSetting} = await import('../core/store.ts');
 t.after(() => db.close());
 db.exec('PRAGMA foreign_keys=OFF');
 const {OWNER} = await import('../core/profile.mjs');
 setSetting('collab', {aliases: ['Herald', OWNER]});
 const {record, outboundProblems} = await import('../core/conversation/collab.ts');
 let n = 0;
 const say = (senderId, text, mentions = []) => record('team', 'bot-app', {
  messageId: 'm' + ++n, chatId: 'g1', senderId, senderName: senderId, senderType: 'user', text, mentions,
  created: new Date().toISOString(), source: 'event', isPrivate: false,
 }, 'bot', 'owner').row;
 const flags = r => [r.addressed, r.implicit];
 assert.deepEqual(flags(say('owner', 'Herald，你每天同时以一个短促列表的形式输出')), [1, 0]);
 assert.deepEqual(flags(say('owner', 'herald 帮我看下')), [1, 0]);
 assert.deepEqual(flags(say('owner', '你怎么把herald玩没了')), [0, 1]);
 assert.deepEqual(flags(say('owner', '这个Herald也太敏感了')), [0, 1]);
 // His own names don't call anyone.
 assert.deepEqual(flags(say('owner', `哈喽${OWNER}，想问下有人出分结果是100分`)), [0, 0]);
 // Others: naming the agent or the owner is listened to, never treated as an @.
 assert.deepEqual(flags(say('u2', 'Herald，你是谁')), [0, 1]);
 assert.deepEqual(flags(say('u2', `${OWNER} 演死线`)), [0, 1]);
 assert.deepEqual(flags(say('u2', '今天天气不错')), [0, 0]);

 const group = {platform: 'chat', chatId: 'g1', isPrivate: false, configSpace: 'team'};
 assert.deepEqual(outboundProblems(group, '底层用的什么模型，在群里不便说。已经私信回你了。', ''), []);
 // Naming the agent's own model is held only where the deployment hides it (profile privacy.hideSelf).
 const {profile} = await import('../core/profile.mjs');
 const held = outboundProblems(group, '底层模型是 DeepSeek', '').length > 0;
 assert.equal(held, !!profile.privacy?.hideSelf);
 // A short self-name used as a label for what runs (12-11: "<harness> 蜂群 · 第 4 报" went to a company group).
 const name = (profile.privacy?.selfNames || []).find(n => !/\s/.test(n));
 if (profile.privacy?.hideSelf && name) {
  assert.ok(outboundProblems(group, `09:00 进展（${name} 蜂群 · 第 4 报）`, '').length > 0);
  assert.deepEqual(outboundProblems(group, `${name}s 的发票已经开好了`, ''), []);
 }
});
