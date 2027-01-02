// Shared by Node and Vite. A deployment may point to a plugin checkout or to its
// extensions/ directory. Stable ordering matters for hook precedence.
import {selectedDirs} from './modules.ts';
import {existsSync, readdirSync} from 'node:fs';
import {basename, delimiter, join, resolve} from 'node:path';

export function validChannelId(id: string) {
 return /^[a-z][a-z0-9_-]{0,39}$/.test(id) && !['gitlab','feishu_login','web','dashboard','hook','cli','system'].includes(id);
}

export function externalDirs(raw = '', manifest: 'extension.json' | 'channel.json' | 'harness.json' = 'extension.json'): string[] {
 const entries = raw.split(delimiter).flatMap(part => part.split(',')).map(s => s.trim()).filter(Boolean);
 const dirs = entries.flatMap(entry => {
  const path = resolve(entry);
  if (existsSync(join(path, manifest))) return [path];
  try {
   const dirs = readdirSync(path, {withFileTypes:true})
    .filter(d => d.isDirectory() && !/^[._]/.test(d.name) && existsSync(join(path, d.name, manifest)))
    .map(d => join(path,d.name)).sort();
   if (dirs.length) return dirs;
   console.warn('[components] No', manifest, 'found under', path);
  } catch { console.warn('[extensions] Cannot open extension directory', path); }
  return [];
 });
 return [...new Set(dirs)];
}

// Explicit replacements are resolved identically by the dashboard and the control service.
// Never fall back to a different implementation when a requested replacement is missing.
function components(kind: 'channel'|'harness', internal: string[], extra?: string, replace?: string) {
 const overrides = new Set((replace || '').split(',').map(id => id.trim()).filter(Boolean));
 const external = externalDirs(extra,kind === 'channel' ? 'channel.json' : 'harness.json');
 const local = internal.filter(dir => !overrides.has(basename(dir)));
 const ids = new Set(local.map(dir => basename(dir)));
 for (const dir of external) {
  const id = basename(dir);
  if ((kind === 'channel' && !validChannelId(id)) || ids.has(id)) throw new Error('Invalid or duplicate '+kind+': '+id);
  ids.add(id);
  overrides.delete(id);
 }
 if (overrides.size) throw new Error('Missing replacement '+kind+': '+[...overrides].join(', '));
 return selectedDirs(kind === 'channel' ? 'channels' : 'harnesses',[...local,...external]);
}

export function channelDirs(internal: string[], extra = process.env.HERALD_CHANNELS, replace = process.env.HERALD_REPLACE_CHANNELS) {
 return components('channel',internal,extra,replace);
}

export function harnessDirs(internal: string[], extra = process.env.HERALD_HARNESSES, replace = process.env.HERALD_REPLACE_HARNESSES) {
 return components('harness',internal,extra,replace);
}

export function bundledDirs(kind: 'harness'|'channel') {
 const base = resolve(kind === 'channel' ? 'channels' : 'harnesses');
 if (!existsSync(base)) return [];
 return readdirSync(base,{withFileTypes:true})
  .filter(d=>d.isDirectory() && !/^[._]/.test(d.name) && existsSync(join(base,d.name,kind+'.ts')))
  .map(d=>join(base,d.name));
}

export function serverEntry(dir: string) {
 return ['index.ts', 'index.mjs', 'index.js'].map(file => join(dir,file)).find(path => existsSync(path));
}

export function webEntry(dir: string) {
 return ['index.tsx','index.jsx','index.mjs','index.js'].map(file => join(dir,'web',file)).find(path => existsSync(path));
}
