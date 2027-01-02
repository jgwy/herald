import {createDecipheriv, scryptSync} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir, open, rename, rmdir, unlink} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

async function readPassphrase() {
 process.stderr.write('输入备份口令：');
 // Readline controls echo in terminal mode. Suppress its rendered input, including the passphrase.
 const silent = new Writable({write(_chunk, _encoding, next) { next(); }});
 const lines = createInterface({input: process.stdin, output: silent, terminal: !!process.stdin.isTTY});
 try {
  for await (const line of lines) return line;
  throw new Error('没有收到备份口令');
 } finally {
  lines.close();
  process.stderr.write('\n');
 }
}

async function decrypt(file, target, passphrase) {
 const input = await open(file, 'r');
 try {
  const {size} = await input.stat();
  const header = Buffer.alloc(36), tag = Buffer.alloc(16);
  if (size <= header.length + tag.length ||
      (await input.read(header, 0, header.length, 0)).bytesRead !== header.length ||
      !header.subarray(0, 8).equals(Buffer.from('HERALD01')) ||
      (await input.read(tag, 0, tag.length, size - tag.length)).bytesRead !== tag.length) {
   throw new Error('备份格式错误或文件不完整');
  }
  const key = scryptSync(passphrase, header.subarray(8, 24), 32);
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(24));
  decipher.setAuthTag(tag);

  await mkdir(dirname(target), {recursive: true, mode: 0o700});
  // Claim this directory exclusively, even when two restores choose the same destination.
  await mkdir(target, {mode: 0o700});
  const partial = join(target, 'backup.tar.gz.partial'), archive = join(target, 'backup.tar.gz');
  try {
   const body = input.createReadStream({start: header.length, end: size - tag.length - 1});
   await pipeline(body, decipher, createWriteStream(partial, {flags: 'wx', mode: 0o600}));
   await rename(partial, archive);
  } catch (error) {
   await unlink(partial).catch(e => { if (e.code !== 'ENOENT') throw e; });
   await rmdir(target);
   throw error;
  }
  return archive;
 } finally {
  await input.close();
 }
}

const [file, directory] = process.argv.slice(2);
try {
 if (!file || !directory) throw new Error('用法：node decrypt-backup.mjs <备份.enc> <新的输出目录>');
 const archive = await decrypt(file, resolve(directory), await readPassphrase());
 console.log(`已解密到 ${archive}。恢复步骤见 docs/en/getting-started.md 的「备份与恢复」。`);
} catch (error) {
 console.error(error.code === 'EEXIST' ? '输出目录已存在，请使用新目录。' : '解密失败：' + error.message);
 process.exitCode = 1;
}
