// Runs one extension in a throwaway container for owner_config action=extension op=try (core/broker/trial.ts): no network,
// an empty data directory, a random key. Reads {name, secrets, mock, call} as JSON on stdin, prints one JSON line.
import {randomBytes} from 'node:crypto';
import {writeFileSync} from 'node:fs';
let raw = '';
for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw), logs = [];
const out = r => { process.stdout.write('\n@@TRIAL ' + JSON.stringify({...r, logs: logs.slice(-40)}) + '\n', () => process.exit(0)); };
for (const k of ['log', 'info', 'warn', 'error']) console[k] = (...a) => { if (logs.length < 200) logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ').slice(0, 400)); };
process.on('unhandledRejection', e => out({ok: false, stage: 'unhandledRejection', error: String(e?.stack || e).slice(0, 1500)}));
process.on('uncaughtException', e => out({ok: false, stage: 'uncaughtException', error: String(e?.stack || e).slice(0, 1500)}));
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const calls = [];
// Outside requests: answered from `mock` ([{match, status, body, headers}], match = part of the URL), else refused.
globalThis.fetch = async (url, init) => {
 const u = String(url?.url || url);
 calls.push({method: init?.method || 'GET', url: u.slice(0, 300)});
 const m = (input.mock || []).find(x => u.includes(String(x.match)));
 if (!m) throw new Error(`试跑沙箱没有网络：${u.slice(0, 120)}（在 mock 里给它一个回应）`);
 return new Response(typeof m.body === 'string' ? m.body : JSON.stringify(m.body ?? {}), {status: m.status || 200, headers: m.headers || {'content-type': 'application/json'}});
};
let stage = 'load';
try {
 const {saveCredential} = await import('/t/core/store.ts');
 delete process.env.HERALD_KEY; // the sandbox's own random key; the name alone looked like a leak
 for (const [n, v] of Object.entries(input.secrets || {})) saveCredential('private', 'secret:' + n, typeof v === 'object' ? v : {value: String(v)});
 const {readExtension, checkNames, needsRestart, swapExtension} = await import('/t/core/extensions.ts');
 const ext = await readExtension('/t/extensions/' + input.name);
 stage = 'names';
 checkNames(ext);
 const restart = needsRestart(ext, false) || needsRestart(ext, true);
 const about = {tools: Object.keys(ext.tools || {}), ownerActions: Object.keys(ext.ownerActions || {}), hooks: Object.keys(ext).filter(k => typeof ext[k] === 'function'), hot: !restart, ...(restart ? {restart} : {})};
 let result;
 if (input.start) { stage = 'start'; await ext.start?.(); await new Promise(r => setTimeout(r, 3000)); }
 if (input.call) {
  stage = 'call ' + input.call.tool;
  const tool = ext.tools?.[input.call.tool];
  if (!tool) throw new Error('没有工具 ' + input.call.tool);
  const task = {id: 'trial', space_id: 'private', mode: 'work', title: '试跑', prompt: '', origin: '{"platform":"dashboard"}', approved: new Date().toISOString(), executor: 'trial', status: 'running'};
  result = await tool.run({task, task_id: 'trial', space_id: 'private'}, input.call.args || {});
 }
 if (input.start) { stage = 'stop'; await ext.stop?.(); }
 out({ok: true, ...about, ...(input.call ? {result} : {}), fetches: calls});
} catch (e) {
 out({ok: false, stage, error: String(e?.stack || e).slice(0, 1500), fetches: calls});
}
