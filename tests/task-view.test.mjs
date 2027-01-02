import assert from 'node:assert/strict';
import test from 'node:test';
import {readTaskView, taskSearch, taskAttention, taskPermissions, taskResultText} from '../web/lib/task-view.ts';

test('task drawer hides trailing reply markers without rewriting ordinary text', () => {
 assert.equal(taskResultText(null),'');
 assert.equal(taskResultText('MY_NO_REPLY'),'MY_NO_REPLY');
 for (const marker of ['[静默]', '【静默】', 'NO_REPLY', '静默']) assert.equal(taskResultText(' '+marker+'\n'),'');
 assert.equal(taskResultText('Done.\n[静默]\nNO_REPLY'),'Done.');
 assert.equal(taskResultText('Explain NO_REPLY here.'),'Explain NO_REPLY here.');
});

const pending = {id:'p', space_id:'A', status:'awaiting_approval', approved:null,
 origin:JSON.stringify({platform:'web', userId:'alice'})};
const resume = {...pending, id:'r', status:'blocked', approved:'2026-12-30T10:00:00Z'};
const tasks = [pending, resume,
 {...resume, id:'peer', origin:JSON.stringify({platform:'feishu'})},
 {...pending, id:'elsewhere', space_id:'B'},
 {...pending, id:'background', mode:'distill'},
 {...pending, id:'listen', category:'listen'},
];
const questions = [{task_id:'p', answer:null}, {task_id:'elsewhere', answer:null}, {task_id:'r', answer:'done'}];

test('action cards, badges and drawer permissions agree for writable and read-only accounts', () => {
 const ids = rows => rows.map(t => t.id);
 for (const [role, writableSpaces, actions, awaiting, answers] of [
  ['owner', ['A','B'], ['p','r','peer'], [], 1],
  ['admin', ['A'], ['r','peer'], ['p'], 0],
  ['member', ['A'], ['r'], ['p'], 0],
  ['member', [], [], ['p'], 0],
  ['guest', [], [], ['p'], 0],
 ]) {
  const actor = {role, userId:'alice', writableSpaces};
  const inbox = taskAttention({actor,tasks,questions},'A');
  assert.deepEqual(ids(inbox.decisions),actions);
  assert.deepEqual(ids(inbox.waiting),awaiting);
  assert.equal(inbox.questions.length,answers);
  assert.equal(inbox.count,actions.length + answers);
  assert.equal(taskPermissions(actor,pending).approve,role==='owner');
  assert.equal(taskPermissions(actor,resume).resume,actions.includes('r'));
 }
 const owner = {role:'owner', writableSpaces:['A','B']};
 const other = taskAttention({actor:owner, tasks, questions},'B');
 assert.deepEqual(ids(other.decisions),['elsewhere']);
 assert.deepEqual(other.questions.map(q=>q.task_id),['elsewhere']);
});

test('tasks, filtered history and deep links round-trip the same query and reset to defaults', () => {
 const view = {space:'alpha',kind:'distill',filter:'complete',query:'a&b? /归档',history:true};
 const params = taskSearch(view);
 for (const url of ['#/tasks','#/tasks/abc123','#/settings/tasks']) {
  assert.deepEqual(readTaskView(url+params),view);
 }
 assert.equal(taskSearch(readTaskView('#/tasks?kind=unknown&filter=unknown')), '');
 assert.equal(taskSearch(readTaskView('#/tasks')), '');
 assert.deepEqual(readTaskView('#/tasks?space=A'),{space:'A',kind:'task',filter:'all',query:'',history:false});
});
