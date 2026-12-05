// Long-term wakes go through Cryochamber (github.com/GiggleLiu/cryochamber, the cryo daemon), short ones through the
// in-process scheduler. Division of labour:
// - in-process: anything that should run now or within 30 minutes (messages, short follow-ups);
// - Cryochamber: a task scheduled 30+ minutes ahead (watch a training until it ends, follow up in three days, weekly
//   rounds). One chamber, /srv/herald/chambers/longterm, whose agent (longwake-agent.mjs) asks the control service
//   which long-term tasks are due (they start) and which are coming (they become the chamber's TODOs, so the daemon
//   sleeps until the next one), then hibernates; a failed session exits non-zero and the daemon retries with backoff.
//   Herald nudges the chamber (cryo send) whenever a long-term wake is set.
// - safety net: a long-term task the chamber has not woken 10 minutes after its time (or while the daemon is down) is
//   started by the in-process scheduler, with an event saying so.
import {db, root, now, event, setSetting} from '../store.ts';
import {AGENT as AGENT_NAME, TZ, localTime} from '../profile.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';

const exec = promisify(execFile);
export const LONG_MS = 30 * 60e3, GRACE_MS = 10 * 60e3;
export const CHAMBER = join(root, 'chambers', 'longterm');
const CRYO = '/usr/local/bin/cryo';
const AGENT = '/usr/local/bin/node ' + resolve('core/tasks/longwake-agent.mjs');
const TOML = `# Herald long-term wakes (core/tasks/longwake.ts)\nagent = "${AGENT}"\nmax_session_duration = 300\nwatch_dirs = ["messages/inbox"]\n`;
const PLAN = `# ${AGENT_NAME} 长期唤醒\n\n这个舱只做一件事：替 ${AGENT_NAME} 记住 30 分钟以后才要继续的任务，到点叫醒它们。\nTODO 由 longwake-agent.mjs 按 ${AGENT_NAME} 数据库自动同步（文字以「Herald 唤醒」开头），不要手工改。\n`;
const env = () => ({...process.env, HOME: root, TZ, CRYO_NO_SERVICE: '1'});

/** Woken by the chamber in this process's lifetime (after a restart the safety net covers the gap). */
export const cryoWoken = new Set<string>();
const warned = new Set<string>();

export function daemonAlive() {
 try { const pid = JSON.parse(readFileSync(join(CHAMBER, 'timer.json'), 'utf8')).pid; return !!pid && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('cryo'); } catch { return false; }
}

/** Chamber files and a running daemon; called at startup. */
export async function ensureChamber() {
 // Cryochamber is optional: without it every wake runs from the in-process scheduler (inProcessMayStart).
 if (!existsSync(CRYO)) { console.log(`[longwake] ${CRYO} not installed: long-term wakes run in-process`); return false; }
 mkdirSync(CHAMBER, {recursive: true, mode: 0o700});
 if (!existsSync(join(CHAMBER, 'cryo.toml'))) await exec(CRYO, ['init', '--agent', AGENT], {cwd: CHAMBER, env: env()});
 let changed = false;
 if (readFileSync(join(CHAMBER, 'cryo.toml'), 'utf8') !== TOML) { writeFileSync(join(CHAMBER, 'cryo.toml'), TOML); changed = true; }
 if (!existsSync(join(CHAMBER, 'plan.md')) || readFileSync(join(CHAMBER, 'plan.md'), 'utf8') !== PLAN) writeFileSync(join(CHAMBER, 'plan.md'), PLAN);
 if (!daemonAlive()) await exec(CRYO, ['start'], {cwd: CHAMBER, env: env()});
 else if (changed) await exec(CRYO, ['restart'], {cwd: CHAMBER, env: env()});
 return daemonAlive();
}

/** Wake the chamber now so it re-reads the long-term schedule (a wake was set, moved or dropped). */
export function nudgeChamber(reason: string) {
 if (!daemonAlive()) return;
 void exec(CRYO, ['send', reason.slice(0, 200)], {cwd: CHAMBER, env: env(), timeout: 20000}).catch(() => {});
}

/** A scheduled task belongs to the chamber when its wake was set 30+ minutes ahead (updated = when it was scheduled). */
export function cryoOwned(t: any) {
 return t?.status === 'scheduled' && !!t.next_wake && Date.parse(t.next_wake) - Date.parse(t.updated) >= LONG_MS;
}

/** Whether the in-process scheduler may start this due task now. */
export function inProcessMayStart(t: any) {
 if (!cryoOwned(t) || cryoWoken.has(t.id) || !daemonAlive()) return true;
 if (Date.now() < Date.parse(t.next_wake) + GRACE_MS) return false;
 if (!warned.has(t.id)) { warned.add(t.id); event('error', `Cryochamber 没有按时唤醒长期任务（应在 ${t.next_wake}），由内置调度器补上`, t.space_id, t.id); }
 return true;
}

// Minutes as the chamber reads them (local time in the configured zone, which the daemon runs in), rounded up so it never
// wakes before the task is due.
const localMinute = (ms: number) => localTime(Math.ceil(ms / 60000) * 60000, 16).replace(' ', 'T');

/** One chamber session: start what is due, return what is coming (the agent turns it into TODOs). */
export function longWakeSync() {
 const rows = (db.prepare("SELECT id,space_id,title,next_wake,updated,status FROM tasks WHERE status='scheduled'").all() as any[]).filter(cryoOwned);
 const woken: string[] = [], upcoming: any[] = [], t0 = Date.now();
 for (const t of rows) {
  const at = Date.parse(t.next_wake);
  if (at <= t0 + 30000) { cryoWoken.add(t.id); woken.push(t.id); event('progress', 'Cryochamber 按时唤醒了这个长期任务', t.space_id, t.id); }
  else upcoming.push({id: t.id, title: String(t.title || '').replace(/\s+/g, ' ').slice(0, 60), at: localMinute(at)});
 }
 setSetting('cryoHealth', {at: now(), woken: woken.length, upcoming: upcoming.length});
 return {woken, upcoming};
}

export function longWakeStatus() {
 let h: any = null; try { h = JSON.parse(String((db.prepare("SELECT value FROM settings WHERE key='cryoHealth'").get() as any)?.value || 'null')); } catch {}
 const owned = (db.prepare("SELECT id,title,next_wake,updated,status FROM tasks WHERE status='scheduled'").all() as any[]).filter(cryoOwned);
 return {daemon: daemonAlive() ? 'running' : 'down', lastSession: h, longTermTasks: owned.map(t => ({id: t.id.slice(0, 8), title: t.title, wake: t.next_wake}))};
}
