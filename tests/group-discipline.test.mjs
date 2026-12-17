// Groups get a few messages a round and nothing twice (core/broker/routes/messages.ts groupCrowding; collab.ts echo
// check in enqueue). 12-10/11 under one harness: progress floods, subagents' notes and the same answer twice in one group.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-group-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db, now} = await import('../core/store.ts');
const {groupCrowding} = await import('../core/broker/routes/messages.ts');
const {enqueue} = await import('../core/conversation/collab.ts');

db.exec('PRAGMA foreign_keys=OFF');
const group = {platform: 'chat', configSpace: 'team', chatId: 'g1', isPrivate: false};
const sent = (task, body, kind = 'message', minsAgo = 0) => db.prepare(
 "INSERT INTO outbox(id,task_id,origin,body,created,kind,status) VALUES(?,?,?,?,?,?, 'sent')",
).run(randomUUID(), task, JSON.stringify(group), body, new Date(Date.now() - minsAgo * 60e3).toISOString(), kind);
const started = (task, minsAgo) => db.prepare("INSERT INTO events(space_id,task_id,kind,message,created) VALUES('team',?,'running','x',?)")
 .run(task, new Date(Date.now() - minsAgo * 60e3).toISOString());

test('an eleventh message to the group in one round is refused; a new round starts over', () => {
 started('t1', 60);
 for (let i = 1; i <= 10; i++) sent('t1', `第${i}条进展：第 ${i} 个阶段的内容各不相同，编号 ${i * 7919}`, 'message', 30);
 assert.match(groupCrowding('t1', group, '第十一条进展：结果出来了，准确率九十'), /这一轮已经往这个群发了 10 条/);
 started('t1', 1);
 assert.equal(groupCrowding('t1', group, '新一轮：结果出来了，准确率九十'), null);
});

test('nearly the same as a recent group message is refused, an old one is not', () => {
 sent('t2', '撤不掉，原因在权限：那条消息是应用账号发的，用你的身份调撤回接口被拒', 'result', 5);
 assert.match(groupCrowding('t3', group, '撤不掉，原因在权限：那条消息是应用账号发的，用你的身份调撤回接口被拒了'), /几乎一样/);
 // Sent again on purpose (a daily report of the same shape, a correction): repeat=true lets it through.
 assert.equal(groupCrowding('t3', group, '撤不掉，原因在权限：那条消息是应用账号发的，用你的身份调撤回接口被拒了', true), null);
 sent('t4', '周报已经发到群里，附件是完整版 PDF，请大家查收', 'message', 45);
 assert.equal(groupCrowding('t5', group, '周报已经发到群里，附件是完整版 PDF，请大家查收'), null);
});

test("a result that echoes another task's recent group message stays unsent", () => {
 sent('t6', '今天的安全日报已经整理完毕，共三条高危漏洞需要关注', 'message', 2);
 const id = enqueue(group, '今天的安全日报已经整理完毕，共三条高危漏洞需要关注。', {taskId: 't7', kind: 'result'});
 const row = db.prepare('SELECT status, error FROM outbox WHERE id=?').get(id);
 assert.equal(row.status, 'silent');
 assert.match(row.error, /几乎一样/);
});

test('a final answer that is only an API JSON reply is not posted to a group', () => {
 const id = enqueue(group, '{"ack": true, "candidate": "Herald", "thread_bound": true}', {taskId: 't8', kind: 'result'});
 const row = db.prepare('SELECT status, error FROM outbox WHERE id=?').get(id);
 assert.equal(row.status, 'silent');
 assert.match(row.error, /原始数据/);
});

test("a final answer that only reports the reply it already sent stays unsent", async () => {
 const {alreadySent} = await import('../core/conversation/sent-checks.ts');
 sent('t9', '同意社招。我的 CTO 只担技术侧：架构选型、代码与安全评审标准、技术面试和录用口径。业务、运营、交付这些线招有实战经验的负责人进来，各对自己那条线拍板。', 'message', 0);
 assert.ok(alreadySent('t9', group, '已在主群回复王老师：同意社招，CTO 只承担技术侧（架构选型、代码与安全评审标准、技术面试与录用标准）'));
});

test("real answers that mention 确认/回复 are not taken for reports", async () => {
 const {alreadySent} = await import('../core/conversation/sent-checks.ts');
 sent('t10', '我看一下', 'message', 0);
 for (const t of ['已确认：问题出在 config.yaml 第 30 行的端口写错了，改成 8080 后重启即可。', '这三个人都没回复，建议明天再催一次。',
  '我已经看完了，结论：可以上线，需要确认的只有一点：版本号。', '已回复的同学有 3 位：张三、李四。'])
  assert.equal(alreadySent('t10', group, t), null, t);
 assert.ok(alreadySent('t10', group, '我已在话题中正式回复王老师，等他确认。'));
});

test("a card button never carries an approval or a command", async () => {
 const {decidesApproval} = await import('../core/conversation/owner-commands.ts');
 for (const l of ['批准', '同意', '可以', '好', '行', '批准 ab12cd', '批准了', '拒绝', 'OK', 'yes', 'ab12cd', '不同意'])
  assert.ok(decidesApproval(l), l);
 for (const l of ['已读', '稍后提醒', '不用了', '明天再说', '看看示例']) assert.ok(!decidesApproval(l), l);
});
