// What Herald installed on itself: the list (<data>/extensions-installed.json), the immutable version folders
// (<data>/ext/<first 12 of sha256>/<name>; older installs are in ext/extensions/<name>) and their fingerprints.
// Preserve legacy approved versions and their backup paths across upgrades.
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {getSetting, root, setSetting} from './store.ts';
import {checkBackupPath} from './tasks/backup-files.ts';

export const INSTALL_ROOT = join(root, 'ext');
const LIST = join(root, 'extensions-installed.json');
export type Version = {version: string, sha256: string, installed: string, task: string, approval: string};
/** boots: starts since it last ran for a minute (a crash loop turns it off); off: why it is not loaded. */
export type Installed = Version & {off?: string, boots?: number, history?: Version[]};
export function installedExtensions(): Record<string, Installed> { try { return JSON.parse(readFileSync(LIST, 'utf8')); } catch { return {}; } }
export function saveInstalled(l: Record<string, Installed>) { const tmp = LIST + '.tmp'; writeFileSync(tmp, JSON.stringify(l, null, 1)); renameSync(tmp, LIST); }
/** The folder of one version. The depth is the same everywhere, so `../../core/sdk.ts` resolves through <data>/ext/core. */
export const versionDir = (name: string, v: {sha256: string, installed: string}) =>
 join(INSTALL_ROOT, v.installed < '2026-11-23T12:00' ? 'extensions' : v.sha256.slice(0, 12), name);

// Retain declared directories across upgrades, disable/enable and uninstall: data can outlive its code.
const DATA_DIRS = 'extensionBackupDirs';
export function rememberDataDirs(name: string, dirs: string[]) {
 const known: Record<string, string[]> = getSetting(DATA_DIRS, {});
 dirs.forEach(checkBackupPath);
 const previous = Object.hasOwn(known, name) ? known[name] : [];
 if (Object.hasOwn(known, name) && dirs.every(dir => previous.includes(dir))) return;
 setSetting(DATA_DIRS, {...known, [name]: [...new Set([...previous, ...dirs])]});
}

export function savedDataDirs() {
 const known: Record<string, string[]> = getSetting(DATA_DIRS, {});
 const unregistered = Object.keys(installedExtensions()).some(name => !Object.hasOwn(known, name));
 return {dirs: [...new Set(Object.values(known).flat())], unregistered};
}

export function walkFiles(dir: string, base = dir): string[] {
 return readdirSync(dir).flatMap(n => {
  const f = join(dir, n), st = lstatSync(f);
  if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw Object.assign(new Error(`不允许符号链接或特殊文件：${relative(base, f)}`), {statusCode: 400});
  return st.isDirectory() ? walkFiles(f, base) : [relative(base, f)];
 }).sort();
}
export function fingerprint(dir: string, files = walkFiles(dir)) {
 const hash = createHash('sha256');
 for (const f of files) hash.update(f + '\0').update(readFileSync(join(dir, f))).update('\0');
 return hash.digest('hex');
}
