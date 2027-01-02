// The dashboard builder and server read the same operator-supplied selection.
// No imports of plugins, credentials, profile or the database during a build.
import {readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {z} from 'zod';

const names = z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)).refine(
 list => new Set(list).size === list.length, 'Duplicate module');
const schema = z.strictObject({
 dashboard: z.boolean().default(true),
 cli: z.boolean().default(true),
 channels: names.optional(),
 extensions: names.optional(),
 harnesses: names.optional(),
});
export type ModuleKind = 'channels'|'extensions'|'harnesses';

export function modulePlan(path = process.env.HERALD_MODULES) {
 return schema.parse(path ? JSON.parse(readFileSync(path,'utf8')) : {});
}
export const modules = modulePlan();

export function selectModules<T>(kind:ModuleKind, entries:T[], id:(entry:T)=>string) {
 const include = modules[kind];
 if (!include) return entries;
 const selected = new Map<string,T>();
 for (const entry of entries) {
  const key = id(entry);
  if (!include.includes(key)) continue;
  if (selected.has(key)) throw Error('Duplicate '+kind+': '+key);
  selected.set(key,entry);
 }
 requireModules(kind,selected.keys());
 return include.map(key => selected.get(key)!);
}

export function requireModules(kind:ModuleKind, loaded:Iterable<string>) {
 if (!modules[kind]) return;
 const present = new Set(loaded);
 const missing = modules[kind].filter(id => !present.has(id));
 if (missing.length) throw Error('Missing '+kind+': '+missing.join(', '));
}

export function selectedDirs(kind:ModuleKind, dirs:string[]) {
 return selectModules(kind,dirs,path=>basename(path));
}
