// Dashboard API: Backups: a snapshot now, or an encrypted export download.
import {randomBytes, scrypt, createCipheriv, createDecipheriv} from 'node:crypto';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {pipeline} from 'node:stream/promises';
import {backup} from 'node:sqlite';
import {z} from 'zod';
import {db, root, keyPath, event, now} from '../store.ts';
import {quiescent} from '../tasks/scheduler.ts';
import {savedDataDirs} from '../ext-store.ts';
import {snapshot} from '../tasks/maintenance.ts';
import {backupFiles} from '../tasks/backup-files.ts';
import {verifyLibraryBackup} from '../knowledge/kb.ts';

import {FORMAT_VERSIONS} from '../version.ts';
import {requireRole} from '../auth/guard.ts';
import type {FastifyInstance} from 'fastify';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

/** Accepted backup magic headers (new Herald format and legacy Herald format). */
export const BACKUP_MAGICS = ['HERALD01', 'HERALD01'] as const;
export const BACKUP_MAGIC = 'HERALD01';

export function isSupportedBackupHeader(header: Buffer): boolean {
 if (header.length < 8) return false;
 const magic = header.subarray(0, 8).toString('ascii');
 return (BACKUP_MAGICS as readonly string[]).includes(magic);
}

/** Decrypts an encrypted backup buffer carrying either a HERALD01 or HERALD01 header (async scrypt). */
export async function decryptBackupBuffer(encrypted: Buffer, passphrase: string): Promise<Buffer> {
 const HEADER_LEN = 36, TAG_LEN = 16;
 if (encrypted.length <= HEADER_LEN + TAG_LEN || !isSupportedBackupHeader(encrypted)) {
  throw new Error('备份格式错误或文件不完整');
 }
 const salt = encrypted.subarray(8, 24);
 const iv = encrypted.subarray(24, 36);
 const body = encrypted.subarray(HEADER_LEN, encrypted.length - TAG_LEN);
 const tag = encrypted.subarray(encrypted.length - TAG_LEN);
 const key = await scryptAsync(passphrase, salt, 32);
 const decipher = createDecipheriv('aes-256-gcm', key, iv);
 decipher.setAuthTag(tag);
 return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function backupRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------------------------

app.post('/api/backup/snapshot', async (req) => { requireRole(req, ['owner', 'admin']); return quiescent(() => snapshot()); });

/**
 * Full passphrase-encrypted backup, streamed: "HERALD01" | salt(16) | iv(12) | AES-256-GCM(tar.gz) | tag(16).
 * Format documented in docs/en/getting-started.md; never held in memory — the archive is several GB.
 */
app.post('/api/backup/export', async (req, reply) => {
 requireRole(req, ['owner', 'admin']);
 const {passphrase} = z.object({passphrase: z.string().min(16).max(256)}).parse(req.body);
 // Record each full export and its request origin.
 event('backup', `看板导出了完整备份（来源 ${String(req.headers['x-forwarded-for'] || req.ip).slice(0, 60)}）`);
 await quiescent(async () => {
  const tmp = await mkdtemp('/tmp/herald-export-');
  try {
   const verifyLibrary = verifyLibraryBackup();
   await backup(db, join(tmp, 'herald.sqlite'));
   writeFileSync(join(tmp, 'master.key'), readFileSync(keyPath), {mode: 0o600});
   const salt = randomBytes(16), iv = randomBytes(12);
   const key = await scryptAsync(passphrase, salt, 32);
   const cipher = createCipheriv('aes-256-gcm', key, iv);
   const {dirs, unregistered} = savedDataDirs();
   const tar = spawn('tar', ['-czf', '-', '-C', tmp, 'herald.sqlite', 'master.key',
    '-C', root, ...backupFiles(root, dirs, true, unregistered)], {stdio: ['ignore', 'pipe', 'ignore']});
   const tarExit = new Promise<number | null>(done => {
    tar.once('close', done);
    tar.once('error', () => done(-1));
   });

   reply.hijack();
   reply.raw.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'X-Backup-Format-Version': FORMAT_VERSIONS.backup,
    'X-Database-Schema-Version': FORMAT_VERSIONS.database,
    'Content-Disposition': `attachment; filename="herald-${now().slice(0, 10)}.enc"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
   });
   reply.raw.write(Buffer.concat([Buffer.from(BACKUP_MAGIC), salt, iv]));
   try {
    await pipeline(tar.stdout, cipher, reply.raw, {end: false});
    if (await tarExit !== 0) throw new Error('tar 打包失败');
    verifyLibrary();
    reply.raw.end(cipher.getAuthTag());
    event('backup', '已生成口令加密的完整备份');
   } catch (e: any) {
    // Headers are gone; cutting the connection makes the browser report a failed download instead of a corrupt file.
    tar.kill();
    reply.raw.destroy();
    event('error', '完整备份导出失败：' + String(e?.message).slice(0, 200));
   }
  } finally {
   await rm(tmp, {recursive: true, force: true});
  }
 });
});

}
