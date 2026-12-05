// owner_config action=extension op=try: the extension's code runs once in a throwaway container before anyone is asked to
// approve it. No network, read-only, no capabilities, an empty data directory and a random key: nothing of the service is
// reachable, so no approval is needed. The result goes to the task that asked.
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {profileEnv} from '../profile.mjs';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const IMAGE = process.env.HERALD_IMAGE || 'herald-worker:0.1.0';
const MAX_MS = 45000, MAX_OUT = 512 * 1024;
let running = 0;

export async function runTrial(name: string, dir: string, input: {secrets?: any, mock?: any, call?: any, start?: boolean}) {
 if (running >= 2) throw fail('已有两个试跑在进行，稍后再试', 429);
 running++;
 const box = `herald-trial-${randomBytes(4).toString('hex')}`;
 const mount = (p: string) => existsSync(resolve(p)) ? ['-v', `${resolve(p)}:/t/${p}:ro`] : [];
 const args = ['run', '--rm', '-i', '--init', '--name', box, '--network', 'none', '--user', '10001:10001', '--read-only', '--cap-drop', 'ALL',
  '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--memory', '768m', '--cpus', '1', '--tmpfs', '/tmp:rw,nosuid,size=64m,mode=1777', '--tmpfs', '/data:rw,nosuid,size=64m,mode=1777',
  '-e', 'HERALD_DATA=/data', '-e', 'HERALD_KEY=/data/key', '-e', `HERALD_PROFILE=${profileEnv().HERALD_PROFILE}`, '-e', 'NODE_NO_WARNINGS=1',
  ...['core', 'channels', 'harnesses', 'mcp', 'prompts', 'docs', 'node_modules', 'package.json'].flatMap(mount),
  '-v', `${dir}:/t/extensions/${name}:ro`, '-w', '/t', '--entrypoint', 'node', IMAGE, '/t/core/broker/ext-trial.mjs'];
 try {
  return await new Promise<any>((done, bad) => {
   const p = spawn('docker', args, {stdio: ['pipe', 'pipe', 'pipe']});
   let out = '', err = '';
   const timer = setTimeout(() => { spawn('docker', ['kill', box], {stdio: 'ignore'}).on('error', () => {}); bad(fail(`试跑超过 ${MAX_MS / 1000} 秒，已终止（死循环、一直等待，或 start 没有返回）`, 408)); }, MAX_MS);
   p.stdout.on('data', d => { if (out.length < MAX_OUT) out += d; });
   p.stderr.on('data', d => { if (err.length < 16384) err += d; });
   p.on('error', e => { clearTimeout(timer); bad(fail('试跑沙箱没能启动：' + e.message, 500)); });
   p.on('close', code => {
    clearTimeout(timer);
    const line = out.split('\n').reverse().find(l => l.startsWith('@@TRIAL '));
    if (!line) return bad(fail(`试跑没有结果（exit ${code}）：${err.slice(-800)}`, 500));
    try { done({...JSON.parse(line.slice(8)), note: 'fetches 只记录 fetch；直接开 TCP、起子进程的访问不在里面（沙箱断网，都连不上）'}); } catch { bad(fail('试跑结果太大，无法解析', 500)); }
   });
   p.stdin.on('error', () => {});
   p.stdin.end(JSON.stringify({name, ...input}));
  });
 } finally { running--; }
}
