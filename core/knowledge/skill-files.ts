// The service owns this tree. Workers see read-only copies, never these directories.
import {randomUUID} from 'node:crypto';
import {chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, join, relative, resolve} from 'node:path';
import {root} from '../store.ts';

export const MAX_SKILL_BYTES = 64 * 1024;
export const validSkillId = (id: string) => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
const invalid = (message = '技能路径无效') => Object.assign(new Error(message), {statusCode: 400});

// Check each component below the configured data directory. Its own ancestors may
// be symlinks (e.g. /tmp on macOS). New directories are private to the service.
export function checkSkillDir(dir: string, create = false) {
 const parts = relative(root, dir).split('/');
 if (parts[0] !== 'skills' || !['users', 'spaces'].includes(parts[1]) || !parts[2]) throw invalid();
 let current = resolve(root);
 for (const part of parts) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part)) throw invalid();
  current = join(current, part);
  const stat = lstatSync(current, {throwIfNoEntry: false});
  if (stat && !stat.isDirectory()) throw invalid();
  if (!stat && create) mkdirSync(current, {mode: 0o700});
 }
 return current;
}

export function skillRoot(kind: 'users' | 'spaces', key: string) {
 if (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key)) throw invalid();
 return checkSkillDir(resolve(root, 'skills', kind, key));
}

/** A managed skill has single-line name and description fields and a Markdown body. */
export function parseSkill(id: string, text: string) {
 if (!validSkillId(id) || typeof text !== 'string' || text.includes('\0')) throw invalid('技能名称或正文无效');
 if (Buffer.byteLength(text) > MAX_SKILL_BYTES) throw invalid('技能文件超过 64 KiB');
 const match = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(text.replaceAll('\r\n', '\n'));
 if (!match || !match[2].trim()) throw invalid('请填写技能的元数据与正文');
 function field(key: string) {
  const lines = match![1].split('\n').filter(line => line.startsWith(key + ':'));
  if (lines.length !== 1) throw invalid('请填写唯一的 ' + key);
  return lines[0].slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, '$2').trim();
 }
 const name = field('name');
 const description = field('description');
 if (name !== id) throw invalid('技能 name 需与目录名一致');
 if (!description || description.length > 550 || /^[>|][-+]?$/.test(description)) throw invalid('请填写单行技能说明，最多 550 字');
 return {name, description};
}

/** Validate a prospective publication without accessing the filesystem. */
export function validateSkillMarkdown(id: string, text: string) {
 try { return {ok:true as const,id,...parseSkill(id,text)}; }
 catch (err) { return {ok:false as const,error:err instanceof Error ? err.message : '无效的技能文件'}; }
}

function readManagedFile(file: string, limit: number) {
 if (!lstatSync(file).isFile()) throw invalid('技能文件无效');
 const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw invalid('技能文件无效');
  const real = process.platform === 'linux' ? readlinkSync('/proc/self/fd/' + fd) : realpathSync(file);
  if (real !== join(realpathSync(root), relative(root, file))) throw invalid();
  return {data: readFileSync(fd), executable: !!(stat.mode & 0o111)};
 } finally { closeSync(fd); }
}

export function readSkillFile(dir: string) {
 return readManagedFile(join(checkSkillDir(dir), 'SKILL.md'), MAX_SKILL_BYTES).data.toString('utf8');
}

/** Extension collections can ship scripts and reference material. Copy only
 * regular files, never binding a mutable host directory into the worker. */
export function copySkillAssets(dir: string, target: string) {
 let remaining = 16 * 1024 * 1024;
 let entries = 256;
 function copy(src: string, dest: string, depth: number) {
  if (depth > 8) throw invalid();
  for (const entry of readdirSync(checkSkillDir(src), {withFileTypes: true})) {
   if (entry.name.startsWith('.') || (!depth && entry.name === 'SKILL.md')) continue;
   if (--entries < 0) throw invalid();
   const input = join(src, entry.name);
   const output = join(dest, entry.name);
   if (entry.isDirectory()) {
    mkdirSync(output);
    chmodSync(output, 0o755);
    copy(input, output, depth + 1);
   } else if (entry.isFile()) {
    const {data, executable} = readManagedFile(input, remaining);
    remaining -= data.length;
    writeFileSync(output, data, {flag: 'wx'});
    chmodSync(output, executable ? 0o555 : 0o444);
   } else throw invalid();
  }
 }
 copy(dir, target, 0);
}

export function writeSkillFile(dir: string, text: string) {
 parseSkill(basename(dir), text);
 if (relative(root, dir).split('/').length !== 4) throw invalid();
 const base = checkSkillDir(dir, true);
 const file = join(base, 'SKILL.md');
 const prior = lstatSync(file, {throwIfNoEntry: false});
 if (prior && (!prior.isFile() || prior.nlink !== 1)) throw invalid();
 const temp = join(base, '.' + randomUUID());
 try {
  writeFileSync(temp, text, {mode: 0o600, flag: 'wx'});
  renameSync(temp, file);
 } finally { rmSync(temp, {force: true}); }
}
