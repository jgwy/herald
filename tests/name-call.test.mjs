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
 const {AGENT, OWNER} = await import('../core/profile.mjs');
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
 // Soft model/framework mentions are no longer hard-held; real credentials and cross-company leaks still are.
 const {profile} = await import('../core/profile.mjs');
 assert.deepEqual(outboundProblems(group, '底层模型是 DeepSeek', ''), []);
 assert.ok(outboundProblems(group, '密钥是 tic_abcd1234efgh', '').some(p => /密钥或凭据|credential|key/i.test(p)));
 assert.deepEqual(outboundProblems(group, '附件 C6_InfoTheoretic_20260401.pdf 已整理', ''), []);
 // Apply company markers only to scopes the task read.
 const [company, words] = Object.entries(profile.companyMarkers || {}).find(([k, v]) => !k.startsWith('_') && Array.isArray(v) && v.length) || [];
 if (company) {
  const elsewhere = {...group, configSpace: 'team'};
  assert.deepEqual(outboundProblems(elsewhere, `作者单位：${words[0]}`, '', []), []);
  assert.ok(outboundProblems(elsewhere, `作者单位：${words[0]}`, '', [company]).length > 0);
 }
 // Allow introductions, prompt editing, and discussion of public technologies.
 assert.deepEqual(outboundProblems(group, `大家好，我是 ${AGENT}，${OWNER}的智能体分身，祝大家节日快乐！`, ''), []);
 assert.deepEqual(outboundProblems(group, '我的提示词写法很简单，技术栈也都是开源的。', ''), []);
 // Cross-company leak protection stays intact even when peer spaces share read-only context.
 if (company) {
  assert.ok(outboundProblems({...group, configSpace: 'other-peer'}, `${words[0]} 的内部安排`, '', [company]).length > 0);
 }
});
