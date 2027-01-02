import {t as tr, localeForUser, withLocale, translate} from '../i18n/server.ts';
// Nightly upkeep: async scratch/cache sweeps, watch rules, disk alerts and daily brief.
import {systemMessage} from '../i18n/errors.ts';
import {existsSync,renameSync} from 'node:fs';
import {lstat,readdir, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {db, event, getSetting, now, root, setSetting} from '../store.ts';
import {compacting, exec, kick, running} from './scheduler.ts';
import {grantDigest} from '../access/grants.ts';
import {queuePrivateBrief} from '../conversation/connectors.ts';
import {cacheRoots, cachePool, cachePools} from './dep-cache.ts';
import {AGENT, localTime, tzOffset} from '../profile.mjs';
import {freeBytes, SESSION_FILE_MAX, SESSION_KEEP_DIRS} from './snapshot.ts';
export {runRetention} from './retention.ts';

// Keep long-term memory when reclaiming idle scratch space. Superseded generations expire after a day.
const SESSION_IDLE_DAYS = 14;
const SUPERSEDED_IDLE_DAYS = 1;
const GENERATION = /-[gr](\d+)$/;
// A shared package cache past this size is trimmed oldest-first at night down to DEP_CACHE_TARGET_BYTES.
const DEP_CACHE_MAX_BYTES = 10e9;
const DEP_CACHE_TARGET_BYTES = 7e9;

function generationOf(name: string) {
 let rest = name.split('~')[0];
 const gens: number[] = [];
 for (let m = rest.match(GENERATION); m; m = rest.match(GENERATION)) {
  gens.unshift(Number(m[1]));
  rest = rest.slice(0, m.index);
 }
 return {family: rest, gens};
}

function laterGeneration(a: number[], b: number[]) {
 for (let i = 0; i < Math.max(a.length, b.length); i++) {
  if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
 }
 return false;
}

// Names of the session folders a newer generation (or the busy conversation a fork branched off) has replaced.
function supersededSessions(names: string[]) {
 const newest = new Map<string, number[]>();
 for (const n of names) {
  if (n.includes('~')) continue;
  const {family, gens} = generationOf(n);
  const cur = newest.get(family);
  if (!cur || laterGeneration(gens, cur)) newest.set(family, gens);
 }
 return new Set(names.filter(n => {
  if (n.includes('~')) return true;
  const {family, gens} = generationOf(n);
  return laterGeneration(newest.get(family) || [], gens);
 }));
}

// Low priority for the deletes; ionice is Linux's (util-linux), elsewhere nice alone.
const LOW_IO = existsSync('/usr/bin/ionice') ? ['-n', '15', 'ionice', '-c3'] : ['-n', '15'];
const LIVE_STATUSES = "('queued','running','scheduled','awaiting_approval','paused')";
const SESSION_LAST_SQL = `SELECT MAX(updated) last, SUM(status IN ${LIVE_STATUSES}) live FROM tasks WHERE space_id=? AND (session_key=? OR session_key LIKE ?)`;

async function sessionScratchAsync(dir: string): Promise<string[]> {
 const entries = await readdir(dir, {withFileTypes: true});
 const scratch: string[] = [];
 for (const e of entries) {
  if (e.isDirectory() && SESSION_KEEP_DIRS.has(e.name)) continue;
  if (e.isFile()) {
   try {
    if ((await stat(join(dir, e.name))).size <= SESSION_FILE_MAX) continue;
   } catch {}
  }
  scratch.push(join(dir, e.name));
 }
 return scratch;
}

async function folderTimeAsync(dir: string): Promise<number> {
 let t = 0;
 try { t = (await stat(dir)).mtimeMs; } catch { return Date.now(); }
 const names = await readdir(dir).catch(() => [] as string[]);
 for (const n of names) {
  try { t = Math.max(t, (await stat(join(dir, n))).mtimeMs); } catch {}
 }
 return t;
}

async function newestMtime(p: string): Promise<number> {
 try {
  const st = await stat(p);
  let t = st.mtimeMs;
  if (st.isDirectory()) {
   const entries = await readdir(p);
   for (const n of entries) {
    t = Math.max(t, await newestMtime(join(p, n)));
   }
  }
  return t;
 } catch { return Date.now(); }
}

export async function sweepSessionScratch() {
 const cutoff = Date.now() - SESSION_IDLE_DAYS * 864e5;
 const supersededCutoff = Date.now() - SUPERSEDED_IDLE_DAYS * 864e5;
 const before = freeBytes().free;
 let cleaned = 0;
 const spacesDir = join(root, 'spaces');
 const spaces = await readdir(spacesDir, {withFileTypes: true}).catch(() => []);
 for (const space of spaces) {
  if (!space.isDirectory()) continue;
  const sessions = join(spacesDir, space.name, 'sessions');
  const entries = await readdir(sessions, {withFileTypes: true}).catch(() => []);
  const folders = entries.filter(s => s.isDirectory());
  if (!folders.length) continue;
  const superseded = supersededSessions(folders.map(s => s.name));
  for (const s of folders) {
   const dir = join(sessions, s.name);
   const row: any = db.prepare(SESSION_LAST_SQL).get(space.name, s.name, s.name + '~%');
   if (row?.live) continue;
   // Codex unpacked temp files are never needed across runs, regardless of session age.
   await rm(join(dir, 'codex', '.tmp'), {recursive: true, force: true}).catch(() => {});
   const last = row?.last ? Date.parse(row.last) : await folderTimeAsync(dir);
   if (last > (superseded.has(s.name) ? supersededCutoff : cutoff)) continue;
   const scratch = await sessionScratchAsync(dir).catch(() => [] as string[]);
   if (!scratch.length) continue;
   await exec('nice', [...LOW_IO, 'rm', '-rf', '--', ...scratch], {maxBuffer: 1024 * 1024});
   cleaned++;
  }
 }
 if (cleaned) event('system', tr("Reclaimed about {fourth} GB of temporary files from {cleaned} idle sessions. Older generations expire after {SUPERSEDED_IDLE_DAYS} days and others after {SESSION_IDLE_DAYS} days. Memory retained.", "已清理 {cleaned} 个闲置会话（旧代 {SUPERSEDED_IDLE_DAYS} 天、其余 {SESSION_IDLE_DAYS} 天）里的临时文件（会话记忆保留），腾出约 {fourth} GB", {cleaned, SUPERSEDED_IDLE_DAYS, SESSION_IDLE_DAYS, fourth: ((freeBytes().free - before) / 1e9).toFixed(1)}));
 return cleaned;
}

/** Remove friend workspace inbox/ entries older than maxAgeDays (never touches uploads/ or out/). */
export async function sweepGuestInbox(maxAgeDays = 14) {
 const base = join(root, 'spaces', 'guest', 'workspace');
 const users = await readdir(base, {withFileTypes: true}).catch(() => []);
 if (!users.length) return 0;
 const cutoff = Date.now() - maxAgeDays * 864e5;
 const before = freeBytes().free;
 let removed = 0;
 for (const user of users) {
  if (!user.isDirectory()) continue;
  const inbox = join(base, user.name, 'inbox');
  const entries = await readdir(inbox, {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
   const full = join(inbox, entry.name);
   if ((await newestMtime(full)) >= cutoff) continue;
   try { await rm(full, {recursive: true, force: true}); removed++; } catch {}
  }
 }
 if (removed) event('system', tr("Removed {removed} guest inbox files older than {maxAgeDays} days, freeing about {third} GB.", "已清理 {removed} 个超过 {maxAgeDays} 天的访客 inbox 临时文件，腾出约 {third} GB", {removed, maxAgeDays, third: Math.max(0, (freeBytes().free - before) / 1e9).toFixed(2)}));
 return removed;
}

/** Remove idle deterministic Antigravity HOME directories older than maxAgeDays (never active tasks). */
export async function sweepAgyHomes(maxAgeDays = 14) {
 const base = join(root, 'control', 'agy-homes');
 const entries = await readdir(base, {withFileTypes: true}).catch(() => []);
 if (!entries.length) return 0;
 const cutoff = Date.now() - maxAgeDays * 864e5;
 const activeKeys = new Set([...running.values(), ...compacting.values()].map((p: any) => String(p.sessionKey || p.taskId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32)).filter(Boolean));
 let removed = 0;
 for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  if ([...activeKeys].some(k => entry.name.includes(`-${k}-`))) continue;
  const full = join(base, entry.name);
  // Stray per-session download caches (e.g. .cache/uv) are always rebuildable regardless of session age.
  await rm(join(full, '.cache'), {recursive: true, force: true}).catch(() => {});
  await rm(join(full, '.local', 'share', 'uv'), {recursive: true, force: true}).catch(() => {});
  if ((await newestMtime(full)) >= cutoff) continue;
  try { await rm(full, {recursive: true, force: true}); removed++; } catch {}
 }
 if (removed) event('system', tr("Removed {removed} Antigravity session caches older than {maxAgeDays} days.", "已清理 {removed} 个超过 {maxAgeDays} 天的 Antigravity 会话缓存目录", {removed, maxAgeDays}));
 return removed;
}

export async function trimDepCaches(maxBytes=DEP_CACHE_MAX_BYTES,targetBytes=DEP_CACHE_TARGET_BYTES) {
 const size=async (path:string)=>{
  const {stdout}=await exec('du',['-sk',path],{maxBuffer:1024*1024});
  return Number(stdout.split(/\s/)[0])*1024;
 };
 for(const pool of cachePools()){
  const busy=()=>[...running.values(),...compacting.values()].some(p=>!p.space||cachePool(p.space)===pool);
  if(busy())continue;
  const dirs:string[]=[];
  for(const dir of Object.values(cacheRoots(pool))){
   if((await lstat(dir).catch(()=>null))?.isDirectory())dirs.push(dir);
  }
  if(!dirs.length)continue;
  const total=async ()=>(await Promise.all(dirs.map(size))).reduce((a,b)=>a+b,0);
  const initial=await total();
  if(initial<=maxBytes||busy())continue;
  const items:{path:string,mtime:number}[]=[];
  for(const dir of dirs){
   for(const name of await readdir(dir)){
    const path=join(dir,name),st=await lstat(path).catch(()=>null);
    if(st?.isDirectory())items.push({path,mtime:st.mtimeMs});
   }
  }
  items.sort((a,b)=>a.mtime-b.mtime);
  let bytes=initial,pruned=0;
  for(const item of items){
   if(bytes<=targetBytes||busy())break;
   const used=await size(item.path).catch(()=>0);
   const current=await lstat(item.path).catch(()=>null);
   if(!used||!current?.isDirectory()||current.mtimeMs!==item.mtime||busy())continue;
   // Detach synchronously after checking for new launches. A task arriving
   // during the slow delete creates a fresh cache at its usual path.
   const detached=item.path+'.evict-'+Date.now();
   try{
    renameSync(item.path,detached);
    await exec('nice',[...LOW_IO,'rm','-rf','--',detached],{maxBuffer:1024*1024});
    bytes-=used;
    pruned++;
   }catch{/* A failed deletion remains in the disk budget for the next sweep. */}
  }
  if(pruned)event('system',tr(
   "Dependency cache {pool}: removed {pruned} idle directories. Disk use changed from {before} GB to {after} GB.",
   "依赖缓存（{pool}）已清理 {pruned} 个闲置目录，占用从 {before} GB 降至 {after} GB。",
   {pool,pruned,before:(initial/1e9).toFixed(1),after:((await total())/1e9).toFixed(1)}));
 }
}

// The brief as a card: counts first, then what needs him (stuck, failed, waiting for approval), the rest folded away.
const statusLabels = () => ({
 complete: tr('Completed', '完成'), blocked: tr('Blocked', '卡住'), failed: tr('Failed', '失败'),
 awaiting_approval: tr('Awaiting approval', '等批准'), running: tr('Running', '进行中'),
 queued: tr('Queued', '排队'), scheduled: tr('Scheduled', '定时'), paused: tr('Paused', '暂停'), cancelled: tr('Cancelled', '取消'),
});
const NEEDS_OWNER = ['blocked', 'failed', 'awaiting_approval'];
const BRIEF_LINES = 12;
const BRIEF_TITLE_CHARS = 60;
const BRIEF_ERROR_CHARS = 60;
function briefItem(t:any, labels: Record<string,string>, limit?: number) {
 const title = limit ? t.title.slice(0,limit) : t.title;
 return tr('{title} ({status})','{title}（{status}）',{title, status:labels[t.status] || t.status});
}

function briefCard(day: string, work: any[], granted: string, labels: ReturnType<typeof statusLabels>) {
 const count = (xs: string[]) => work.filter(t => xs.includes(t.status)).length;
 const attention = work.filter(t => NEEDS_OWNER.includes(t.status));
 const rest = work.filter(t => !NEEDS_OWNER.includes(t.status));
 const lines = attention.slice(0, BRIEF_LINES).map(t => `- ${briefItem(t,labels,BRIEF_TITLE_CHARS)}${t.error ? tr(': {error}', '：{error}', {error:systemMessage(t.error).replace(/\s+/g, ' ').slice(0, BRIEF_ERROR_CHARS)}) : ''}`);
 if (attention.length > BRIEF_LINES) lines.push(tr("- {first} more items", "- 还有 {first} 项没列出", {first: attention.length - BRIEF_LINES}));
 const fields = [
  {label: labels.complete, value: String(count(['complete']))},
  {label: tr("Blocked or failed", "卡住或失败"), value: String(count(['blocked', 'failed']))},
  {label: tr("Awaiting approval", "等你批准"), value: String(count(['awaiting_approval']))},
  {label: tr("Other", "其他"), value: String(work.length - count(['complete', 'blocked', 'failed', 'awaiting_approval']))},
 ];
 return {
  title: tr("Daily briefing · {first}", "每日简报 · {first}", {first: day.slice(5)}), tone: 'info' as const, fields,
  lines: [...(lines.length ? [tr("**Needs your attention**", "**需要你看的**"), ...lines] : [tr("No blocked tasks or pending decisions.", "没有卡住或等你的事。")]), ...(granted ? [tr("**Covered by standing grants**: {granted}", "**预先授权放行**：{granted}", {granted})] : [])],
  more: rest.length ? {title: tr("Other items ({length})", "其余 {length} 项", {length: rest.length}), lines: rest.map(t => `- ${briefItem(t,labels,BRIEF_TITLE_CHARS)}`)} : undefined,
 };
}

export function dailyBrief(day: string, saveDocFn?: (p: any, id?: string) => any) {
 return withLocale(localeForUser('owner'), () => buildBrief(day, saveDocFn));
}
function buildBrief(day: string, saveDocFn?: (p: any, id?: string) => any) {
 const labels = statusLabels();
 const since = new Date(Date.parse(day + 'T00:00:00Z') - tzOffset() * 60e3).toISOString();
 const tasks: any[] = db.prepare('SELECT title,status,result,error,space_id,origin,mode,executor FROM tasks WHERE updated>=? ORDER BY updated').all(since) as any[];
 const work = tasks
  .filter(t => t.mode !== 'distill')
  .filter(t => {
   const o = JSON.parse(t.origin || '{}');
   if (o.test) return false;
   if (o.implicit && (t.status === 'blocked' || t.status === 'cancelled')) return false;
   return true;
  })
  .filter(t => t.executor !== 'direct' || ['blocked', 'awaiting_approval'].includes(t.status))
  .filter(t => JSON.parse(t.origin || '{}').platform === 'dashboard' || ['blocked', 'awaiting_approval'].includes(t.status) || t.mode === 'work');
 const lines = work.map(t => `- ${briefItem(t,labels)}${t.error ? tr(': {error}', '：{error}', {error:systemMessage(t.error).slice(0,120)}) : ''}`);
 const granted = grantDigest();
 if (granted) lines.push('- ' + granted);
 const body = lines.join('\n');
 if (lines.length) {
  saveDocFn?.({spaceId: 'private', title: tr("Daily briefing · {day}", "每日简报 · {day}", {day}), body, source: tr("{AGENT} task status log", "{AGENT} 任务状态记录", {AGENT})});
  queuePrivateBrief(tr("{AGENT} daily briefing · {day}\n{body}", "{AGENT} 每日简报 · {day}\n{body}", {AGENT, day, body}), briefCard(day, work, granted, labels));
 }
 setSetting('lastBrief', day);
}

// Watch rules: overdue scheduled wakes, each told to the owner once per task (setting watchTold).
// Running-task stall and overtime detection is owned exclusively by runs.ts patrol (15-minute STALL_MS / RUN_LIMIT_MS).
const LATE_WAKE_MS = 10 * 60e3, LATE_WAKE_TELL_MS = 30 * 60e3;
const iso = (ms: number) => new Date(Date.now() - ms).toISOString();

export function watchRules() {
 return withLocale(localeForUser('owner'), watchOwnerTasks);
}
function watchOwnerTasks() {
 const told: Record<string, string> = getSetting('watchTold', {}) || {};
 const tell = (key: string, msg: string, taskId: string) => {
  if (told[key]) return;
  told[key] = now();
  event('watch', msg, null, taskId);
  queuePrivateBrief('👀 ' + msg);
 };
 for (const t of db.prepare("SELECT id,title,space_id,next_wake FROM tasks WHERE status='scheduled' AND next_wake<?").all(iso(LATE_WAKE_MS)) as any[]) {
  if (!told['late:' + t.id]) {
   told['late:' + t.id] = now();
   event('watch', tr("Late wake (due {next_wake}). Retrying now.", "唤醒迟了（应在 {next_wake}），重新触发调度", {next_wake: t.next_wake}), t.space_id, t.id);
   kick();
   continue;
  }
  if (t.next_wake < iso(LATE_WAKE_TELL_MS)) tell('late2:' + t.id, tr("Task “{first}” was due at {third} and has not run yet. Please check it.", "任务「{first}」该在 {third} 唤醒，到现在还没跑，请看一下。", {first: String(t.title).slice(0, 60), third: localTime(new Date(t.next_wake), 16)}), t.id);
 }
 const day = iso(86400e3);
 for (const k of Object.keys(told)) if (told[k] < day) delete told[k];
 setSetting('watchTold', told);
}

export function diskWatch() {
 try {
  const {free, total} = freeBytes();
  if (free >= Math.max(15e9, total * 0.08)) return;
  const day = localTime(new Date(), 10);
  if (getSetting('diskAlert') === day) return;
  setSetting('diskAlert', day);
  const msg = translate(localeForUser('owner'),"Only {first} GB of {second} GB remains. Free up space soon so {AGENT} can keep running tasks.", "服务器磁盘只剩 {first} GB（共 {second} GB）。写满后 {AGENT} 的所有任务都会失败，请尽快清理。", {first: (free / 1e9).toFixed(1), second: (total / 1e9).toFixed(0), AGENT});
  event('error', msg);
  queuePrivateBrief(msg);
 } catch (e: any) { console.error('[diskWatch]', String(e?.message || e).slice(0, 200)); }
}
