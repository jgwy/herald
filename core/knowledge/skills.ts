// Static packs are deployment-wide. Dynamic packs are resolved once for a task
// attempt, then the broker and all harnesses use that same read-only snapshot.
import {chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {extensions, extensionSkills, extensionSkillDirs, type SkillTask} from '../extensions.ts';
import {AGENT, configDir} from '../profile.mjs';
import {db, hash, root} from '../store.ts';
import {noteSkillRead} from '../db/task-facts.ts';
import {teamContext} from '../team/context.ts';
import {checkSkillDir, copySkillAssets, parseSkill, readSkillFile, skillRoot, validSkillId} from './skill-files.ts';

const directory = resolve('skills');
const workerDir = '/opt/worker/skills';
const runs = resolve(root, 'control', 'skill-runs');
const runDir = (id: string, attempt: number) => join(runs, hash(JSON.stringify([id, attempt])));
type Skill = {id: string, name: string, description: string, path: string, source: string, commit: string | null};
type Pack = {skill: Skill, dir: string, content?: string};
type DynamicPack = Pack & {content: string; assets: boolean};

function folders(base: string) {
 if (!lstatSync(base, {throwIfNoEntry: false})?.isDirectory()) return [];
 return readdirSync(base, {withFileTypes: true})
  .filter(x => x.isDirectory() && /^[A-Za-z0-9._-]+$/.test(x.name) && lstatSync(join(base, x.name, 'SKILL.md'), {throwIfNoEntry: false})?.isFile())
  .map(x => ({id: x.name, dir: join(base, x.name)}));
}

export const userSkills = () => folders(join(configDir, 'skills'));

function skillRoots(): string[] {
 const envDir = process.env.HERALD_SKILLS ? resolve(process.env.HERALD_SKILLS) : '';
 return [...new Set([directory, resolve(root, 'skills'), envDir].filter(Boolean))];
}

function defaultManifestFile(): string {
 const envDir = process.env.HERALD_SKILLS ? resolve(process.env.HERALD_SKILLS) : '';
 const candidates = [
  envDir ? join(envDir, 'manifest.json') : '',
  join(directory, 'manifest.json'),
  join(resolve(root, 'skills'), 'manifest.json'),
  resolve('deploy/skills-manifest.example.json'),
 ].filter(Boolean);
 return candidates.find(f => existsSync(f)) || candidates.at(-1)!;
}

function manifest(file?: string): any {
 try { return JSON.parse(readFileSync(file ?? defaultManifestFile(), 'utf8')); } catch { return {}; }
}

function entry(id: string, dir: string, source: string, commit: string | null): Pack {
 const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
 const name = text.match(/^name:\s*["']?([^\n"']+)/m)?.[1]?.trim() || id;
 const description = (text.match(/^description:\s*(.+)$/m)?.[1] || '').replace(/^["']|["']$/g, '').slice(0, 550);
 return {dir, skill: {id, name, description, path: `${workerDir}/${id}/SKILL.md`, source, commit}};
}

// Pinned commits are full hashes (scripts/fetch-skills needs them); the catalog shows short hashes.
const commitOf = (m: any, id: string): string | null => {
 const src = m.sources?.[id];
 if (!src) return m.commit || null;
 const c = src.commit || src.version || m.commit || null;
 return src.commit && /^[0-9a-f]{40}$/.test(src.commit) ? src.commit.slice(0, 7) : c;
};

let cached: {key: string; packs: Pack[]} | undefined;
function staticPacks(): Pack[] {
 const key = JSON.stringify([process.env.HERALD_SKILLS || '', ...extensions.map(e => e.dir)]);
 if (cached?.key === key) return cached.packs;
 const m = manifest();
 const packs = new Map<string, Pack>();
 for (const base of skillRoots()) {
  const bm = existsSync(join(base, 'manifest.json')) ? manifest(join(base, 'manifest.json')) : m;
  for (const {id, dir} of folders(base)) {
   const own = (bm.own || []).includes(id);
   const label = bm.sources?.[id]?.label || bm.label || String(bm.source || '').replace(/^https?:\/\/github\.com\//, '') || '?';
   packs.set(id, entry(id, dir, own ? AGENT : label, own ? null : commitOf(bm, id)));
  }
 }
 // Preserve deployment precedence: config overrides an extension, which overrides a fetched pack.
 for (const {id, dir} of extensionSkills()) {
  const em = manifest(resolve(dir, '../../skills-manifest.json'));
  const mm = em.sources?.[id] ? em : m;
  packs.set(id, entry(id, dir, mm.sources?.[id]?.label || AGENT, mm.sources?.[id] ? commitOf(mm, id) : null));
 }
 for (const {id, dir} of userSkills()) packs.set(id, entry(id, dir, '自定义', null));
 cached = {key, packs: [...packs.values()]};
 return cached.packs;
}

export function staticSkillConflict(id: string) {
 return staticPacks().some(({skill}) => [skill.id, skill.name].some(n => n.toLowerCase() === id.toLowerCase()));
}

function availableRoot(kind: 'users' | 'spaces', id: string | null) {
 try { return id ? skillRoot(kind, id) : null; } catch { return null; }
}

function skillTask(task: any): SkillTask {
 const ctx = teamContext(task);
 const space = ['private', 'space'].includes(ctx.visibility) && !['guest', 'private', 'shared'].includes(ctx.spaceId);
 return Object.freeze({...ctx, id: task.id, mode: task.mode, space_id: ctx.spaceId,
  userSkillDir: ctx.visibility === 'private' ? availableRoot('users', ctx.userId) : null,
  spaceSkillDir: space ? availableRoot('spaces', ctx.spaceId) : null});
}

// A hook can select nested collections only inside this request's authorized roots.
// The existing catalog reserves both folder IDs and aliases. Team skills win over personal ones.
function discover(task: SkillTask): DynamicPack[] {
 if (!task.userSkillDir && !task.spaceSkillDir) return [];
 const extra = extensionSkillDirs(task);
 const found = new Map<string, DynamicPack>();
 const reserved = new Set(staticPacks().flatMap(({skill}) => [skill.name.toLowerCase(), skill.id.toLowerCase()]));
 for (const [base, source] of [[task.spaceSkillDir, '团队'], [task.userSkillDir, '个人']] as const) {
  if (!base) continue;
  for (const path of [base, ...extra.filter(dir => dir.startsWith(base + '/'))]) {
   let children;
   try { children = folders(checkSkillDir(path)); } catch { continue; }
   for (const {id, dir} of children) {
    if (!validSkillId(id) || found.has(id) || reserved.has(id)) continue;
    try {
     const content = readSkillFile(dir);
     const skill = {id, ...parseSkill(id, content), source, commit: null, path: `${workerDir}/${id}/SKILL.md`};
     found.set(id, {skill, dir, content, assets: path !== base});
    } catch { /* A malformed or concurrently removed skill is local to its collection. */ }
   }
  }
 }
 return [...found.values()];
}

const ordered = (packs: Pack[]) => packs.map(p => p.skill).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const scopeKey = (task: SkillTask) => hash(JSON.stringify([task.spaceId, task.userId, task.visibility, task.instance]));

function packsFor(task?: any): Pack[] {
 if (!task) return staticPacks();
 const context = skillTask(task);
 if (!task.status || task.status === 'queued' || task.status === 'scheduled') return [...staticPacks(), ...discover(context)];
 // On restart an adopted worker keeps its original view. Never substitute a new
 // user's or a new attempt's directories when an old snapshot is missing.
 const base = runDir(task.id, task.attempts);
 const saved = manifest(join(base, 'index.json'));
 if (saved.scope !== scopeKey(context) || saved.attempt !== task.attempts) return staticPacks();
 return [...staticPacks(), ...saved.skills.map((skill: Skill) => ({skill, dir: join(base, 'packs', skill.id)}))];
}

export const skillCatalog = (task?: any) => ordered(packsFor(task));
export const mountedSkills = (task?: any) => packsFor(task).filter(p => p.dir !== join(directory, p.skill.id)).map(p => ({id: p.skill.id, dir: p.dir}));

export function readSkill(name: string, task?: any) {
 const packs = packsFor(task);
 const found = packs.find(p => p.skill.id === name) || packs.find(p => p.skill.name === name);
 if (found) {
  const content = found.content ?? readFileSync(join(found.dir, 'SKILL.md'), 'utf8');
  if (task?.id) noteSkillRead(task.id,found.skill.id,hash(content));
  return {...found.skill, content};
 }
 throw Object.assign(new Error('技能不存在'), {statusCode: 404});
}

function makeMountPoint(dir: string) {
 mkdirSync(dir);
 chmodSync(dir, 0o755); // service umask may be 077, worker runs as a different uid
}

/** Keep dynamic names and contents out of the shared app tree, including mount points.
 * Bundled packs keep their scripts and references via direct read-only binds. */
export function prepareSkills(task: any, attempt: number) {
 const context = skillTask(task);
 const dynamic = discover(context);
 const bundled = staticPacks();
 const base = runDir(task.id, attempt);
 const target = join(base, 'packs');
 const mounted: DynamicPack[] = [];
 const args: string[] = [];
 const overlay = bundled.filter(p => p.dir !== join(directory, p.skill.id));
 if (!dynamic.length && existsSync(directory) && overlay.every(p => lstatSync(join(directory, p.skill.id), {throwIfNoEntry: false})?.isDirectory())) {
  args.push('-v', `${directory}:${workerDir}:ro`);
  for (const {skill, dir} of overlay) args.push('-v', `${dir}:${workerDir}/${skill.id}:ro`);
 } else {
  mkdirSync(base, {recursive: true, mode: 0o700});
  makeMountPoint(target);
  args.push('-v', `${target}:${workerDir}:ro`);
  for (const {skill, dir} of bundled) {
   makeMountPoint(join(target, skill.id));
   args.push('-v', `${dir}:${workerDir}/${skill.id}:ro`);
  }
  for (const pack of dynamic) {
   const dir = join(target, pack.skill.id);
   makeMountPoint(dir);
   try {
    if (pack.assets) copySkillAssets(pack.dir, dir);
    const file = join(dir, 'SKILL.md');
    writeFileSync(file, pack.content, {flag: 'wx'});
    chmodSync(file, 0o444);
    mounted.push(pack);
   } catch { rmSync(dir, {recursive: true, force: true}); }
  }
  writeFileSync(join(base, 'index.json'), JSON.stringify({scope: scopeKey(context), attempt, skills: ordered(mounted)}), {mode: 0o600});
 }
 return {args, catalog: ordered([...bundled, ...mounted])};
}

export function releaseSkills(id: string, attempt: number) {
 try { rmSync(runDir(id, attempt), {recursive: true, force: true}); } catch { /* retry at restart */ }
}

export function sweepSkillRuns() {
 if (!existsSync(runs)) return;
 const active = new Set(db.prepare("SELECT id,attempts FROM tasks WHERE status='running'").all().map(t => runDir(String(t.id), Number(t.attempts))));
 for (const key of readdirSync(runs)) {
  if (/^[a-f0-9]{64}$/.test(key) && !active.has(join(runs, key))) rmSync(join(runs, key), {recursive: true, force: true});
 }
}
