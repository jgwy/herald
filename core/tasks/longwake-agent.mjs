// Cryochamber agent for Herald's long-term wakes (run by the cryo daemon in /srv/herald/chambers/longterm; see
// core/tasks/longwake.ts). One session: ask the control service to start the long-term tasks that are due and list the
// ones still coming, make the chamber's TODOs match that list (so the daemon sleeps until the next one), hibernate.
// Any failure exits non-zero so the daemon retries with backoff.
import {readFileSync, existsSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const agent = '/usr/local/bin/cryo-agent', PREFIX = 'Herald 唤醒 ';
const key = readFileSync((process.env.HERALD_DATA || '/srv/herald') + '/control/scheduler.key', 'utf8');
try {
 await exec(agent, ['receive']).catch(() => {});
 const r = await fetch('http://172.30.77.1:18761/longwake', {method: 'POST', headers: {authorization: `Bearer ${key}`}, signal: AbortSignal.timeout(60000)});
 if (!r.ok) throw new Error(`control service answered ${r.status}`);
 const s = await r.json();
 const want = new Map(s.upcoming.map(u => [`${PREFIX}${u.id.slice(0, 8)} ${u.title}`, u.at]));
 const todos = existsSync('todo.json') ? JSON.parse(readFileSync('todo.json', 'utf8') || '[]') : [];
 for (const t of todos) {
  if (!String(t.text).startsWith(PREFIX) || t.done) continue;
  if (want.get(t.text) === t.at) { want.delete(t.text); continue; }
  if (!t.claimed) await exec(agent, ['todo', 'remove', String(t.id)]);
 }
 for (const [text, at] of want) await exec(agent, ['todo', 'add', '--at', at, text]);
 await exec(agent, ['hibernate', '--linger', '0', '--summary', `唤醒 ${s.woken.length} 个长期任务；还排着 ${s.upcoming.length} 个`]);
} catch (e) {
 await exec(agent, ['hibernate', '--exit', '1', '--linger', '0', '--summary', `同步失败：${String(e?.message || e).slice(0, 200)}`]).catch(() => {});
 process.exitCode = 1;
}
