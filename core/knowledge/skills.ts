// Skills: fetched ones in skills/*/SKILL.md (see skills/manifest.json), extensions' skills
// (extensions/<name>/skills/<skill>/SKILL.md) and the deployment's own (config/skills/<skill>/SKILL.md); the last two are
// mounted at /opt/worker/skills/<skill> in task containers, over a fetched skill of the same name.
// They only change with a deploy, so the catalog is read once (after the extensions are loaded).
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {extensionSkills} from '../extensions.ts';
import {AGENT, configDir} from '../profile.mjs';

/** The deployment's own skills: config/skills/<skill>/SKILL.md. */
export function userSkills(): {id: string, dir: string}[] {
 const d = join(configDir, 'skills');
 return existsSync(d) ? readdirSync(d, {withFileTypes: true}).filter(x => x.isDirectory() && /^[A-Za-z0-9._-]+$/.test(x.name) && existsSync(join(d, x.name, 'SKILL.md'))).map(x => ({id: x.name, dir: join(d, x.name)})) : [];
}
/** Skills mounted over the fetched ones in task containers: extensions', then the deployment's own (which win). */
export const mountedSkills = () => { const own = userSkills(); return [...extensionSkills().filter(e => !own.some(o => o.id === e.id)), ...own]; };

const directory = resolve('skills');

function manifest(file = resolve('skills/manifest.json')): any {
 try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

type Skill = {id: string, name: string, description: string, path: string, source: string, commit: string | null};
let catalog: Skill[] | null = null;
const dirs = new Map<string, string>();

function entry(id: string, dir: string, source: string, commit: string | null): Skill {
 const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
 const name = text.match(/^name:\s*["']?([^\n"']+)/m)?.[1]?.trim() || id;
 const description = (text.match(/^description:\s*(.+)$/m)?.[1] || '').replace(/^["']|["']$/g, '').slice(0, 550);
 dirs.set(id, dir);
 return {id, name, description, path: `/opt/worker/skills/${id}/SKILL.md`, source, commit};
}

// Pinned commits are full hashes (scripts/fetch-skills needs them); the catalog shows third-party ones as short hashes.
const commitOf = (m: any, id: string): string | null => {
 const src = m.sources?.[id];
 if (!src) return m.commit || null;
 const c = src.commit || src.version || m.commit || null;
 return src.commit && /^[0-9a-f]{40}$/.test(src.commit) ? src.commit.slice(0, 7) : c;
};

export function skillCatalog(): Skill[] {
 if (catalog) return catalog;
 const m = manifest();
 const fetched = !existsSync(directory) ? [] : readdirSync(directory, {withFileTypes: true}).filter(d => d.isDirectory() && existsSync(join(directory, d.name, 'SKILL.md'))).map(d => {
  // The deployment's own skills (manifest `own`) are labelled with the agent's name; fetched ones with their source.
  const own = (m.own || []).includes(d.name);
  return entry(d.name, join(directory, d.name),
   // Third-party skills are listed in the manifest's `sources`; anything else came from anthropics/skills.
   own ? AGENT : m.sources?.[d.name]?.label || m.label || String(m.source || '').replace(/^https?:\/\/github\.com\//, '') || '?', own ? null : commitOf(m, d.name));
 });
 // An extension's skill with the same folder name replaces the fetched one. Its label and version come from the
 // `sources` of the extension's own skills-manifest.json (or the core manifest) when listed there (e.g. a CLI's own
 // bundled skill), else it is one of Herald's own.
 const ext = extensionSkills().map(s => { const em = manifest(resolve(s.dir, '../../skills-manifest.json')), mm = em.sources?.[s.id] ? em : m;
  return entry(s.id, s.dir, mm.sources?.[s.id]?.label || AGENT, mm.sources?.[s.id] ? commitOf(mm, s.id) : null); });
 const own = userSkills().map(s => entry(s.id, s.dir, '自定义', null));
 const mounted = [...ext.filter(e => !own.some(o => o.id === e.id)), ...own];
 catalog = [...fetched.filter(f => !mounted.some(e => e.id === f.id)), ...mounted].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
 return catalog;
}

export function readSkill(name: string) {
 const s = skillCatalog().find(s => s.id === name || s.name === name);
 if (!s) throw Object.assign(new Error('技能不存在'), {statusCode: 404});
 return {...s, content: readFileSync(join(dirs.get(s.id)!, 'SKILL.md'), 'utf8')};
}
