// SQLite connection, data root paths, and master key material.
import {checkVolume} from './guard.ts';
import {instance} from '../instance.ts';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, readFileSync, existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const INSTANCE_TAG = instance.tag;

let scratch: string | undefined;
/** With a name, return a path prefix for mkdtemp. Without one, create a private
 * process directory on first use. Callers should remove their own temporary files. */
export function instanceShmDir(name?: string) {
 const prefix = INSTANCE_TAG ? `herald-${INSTANCE_TAG}-` : 'herald-';
 if (name !== undefined) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error('Invalid scratch name');
  return join('/dev/shm',prefix + name);
 }
 if (!scratch) {
  const dir = mkdtempSync(join(existsSync('/dev/shm') ? '/dev/shm' : tmpdir(),prefix));
  process.once('exit', () => { try { rmSync(dir,{recursive:true,force:true}); } catch {} });
  scratch = dir;
 }
 return scratch;
}

export const root = instance.data;
for (const dir of ['control', 'control/claude-sessions', 'spaces', 'snapshots', 'chambers']) {
 mkdirSync(join(root, dir), {recursive: true, mode: 0o700});
}

export const keyPath = instance.key;
if (!existsSync(keyPath)) throw new Error('缺少独立主密钥文件 HERALD_KEY / HERALD_KEY');
export const master = readFileSync(keyPath);
if (master.length !== 32) throw new Error('主密钥长度错误');

export const db = new DatabaseSync(join(root, 'control', 'herald.sqlite'));
try { checkVolume(db,existsSync(join(root,'control','cluster.id'))); }
catch(error){ db.close(); throw error; }
