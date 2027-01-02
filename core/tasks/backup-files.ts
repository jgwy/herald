import {t as tr} from '../i18n/context.ts';
import {lstatSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

// Relative to HERALD_DATA. These four directories are created by the service.
// Keep them mandatory so a missing knowledge library cannot produce a successful backup.
const required = ['spaces', 'chambers', 'library', 'control/claude-sessions'];
const optional = ['ext', 'extensions-installed.json', 'owntools', 'skills', 'control/guest-forwards.json', 'control/kb-edit'];

// Legacy installed extensions could store data in ordinary top-level directories, with no
// persisted declaration. Only the encrypted export picks these up; never recurse into runtime state.
const managed = new Set([
 'spaces', 'chambers', 'library', 'control', 'ext', 'owntools', 'skills', 'secrets', 'tools',
 'snapshots', 'backups', 'extensions-staging', 'egress', 'egress-owner', 'egress-owner-out', 'egress-rw-out',
 'logs', 'cache', 'tmp', 'staging', 'sessions', 'credentials', 'node_modules', 'lost+found',
]);
export function checkBackupPath(entry: string) {
 if (typeof entry !== 'string' || entry.startsWith('-') || entry.includes('\0') ||
     entry.split('/').some(part => !part || part === '.' || part === '..')) {
  throw new Error(tr("Backup paths must be relative to the data directory: {entry}", "备份数据路径必须是数据目录内的相对路径：{entry}", {entry}));
 }
}
/** Files to pass to tar without dereferencing links such as ext/core (the deployed SDK). */
export function backupFiles(root: string, extensionDirs: string[], encrypted = false, unregistered = false): string[] {
 const candidates = [...optional, ...extensionDirs];
 // File-based Git credentials stay out of the unencrypted local snapshot.
 if (encrypted) {
  candidates.push('secrets');
  if (unregistered) {
   const device = lstatSync(root).dev;
   for (const entry of readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || /^[.-]/.test(entry.name) || managed.has(entry.name)) continue;
    if (lstatSync(join(root, entry.name)).dev === device) candidates.push(entry.name);
   }
  }
 }
 candidates.forEach(checkBackupPath);
 const present = candidates.filter(entry => lstatSync(join(root, entry), {throwIfNoEntry: false}));
 const paths = [...new Set([...required, ...present])];
 return paths.filter(path => !paths.some(parent => path.startsWith(parent + '/')));
}
