// Web Chat image upload storage and retrieval routes.
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {FastifyInstance} from 'fastify';
import {db} from '../../store.ts';
import {IS_TEAM} from '../../profile.mjs';
import {TEAM_SPACE, sharedTurn} from '../../team/threads.ts';
import {requireSpaceAccess, taskVisibility} from '../../auth/guard.ts';
import {readFileIn} from '../../container/files.ts';
import {MAX_WEB_IMAGE_BYTES, SAFE_UPLOAD_FILE_RE, webUploadDir, webUploadUrl} from '../../conversation/attachments.ts';

const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), {statusCode});

const IMAGE_MIME_EXT: Record<string, string> = {
 'image/png': 'png',
 'image/jpeg': 'jpg',
 'image/webp': 'webp',
 'image/gif': 'gif',
};
const EXT_MIME: Record<string, string> = {
 png: 'image/png',
 jpg: 'image/jpeg',
 jpeg: 'image/jpeg',
 webp: 'image/webp',
 gif: 'image/gif',
};
export function saveWebUploadImages(spaceId: string, images: {name?: string; mime: string; dataUrl: string}[]) {
 if (!images.length) return [];
 const dir = webUploadDir(spaceId);
 const prepared = images.map(item => {
  const m = String(item.dataUrl || '').match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) throw fail('仅支持 PNG / JPG / WebP / GIF 格式图片', 400);
  const mime = m[1];
  const ext = IMAGE_MIME_EXT[mime];
  if (!ext) throw fail('不支持的图片格式', 400);
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) throw fail('图片内容为空', 400);
  if (buf.length > MAX_WEB_IMAGE_BYTES) throw fail('单张图片不能超过 8MB', 400);
  const fileName = `${randomUUID()}.${ext}`;
  const cleanName = String(item.name || '').replace(/[^\w.\-\u4e00-\u9fff ]/g, '_').trim().slice(0, 80) || fileName;
  return {fileName, buf, name: cleanName, mime};
 });
 mkdirSync(dir, {recursive: true, mode: 0o750});
 return prepared.map(({fileName, buf, name, mime}) => {
  writeFileSync(join(dir, fileName), buf, {mode: 0o640, flag: 'wx'});
  return {url: webUploadUrl(spaceId, fileName), name, mime};
 });
}

export function registerUploadRoutes(app: FastifyInstance) {
 app.get('/api/chat/uploads/:space/:file', async (req: any, reply) => {
  const spaceId = String(req.params?.space || '');
  const fileName = String(req.params?.file || '');
  if (!SAFE_UPLOAD_FILE_RE.test(fileName)) throw fail('无效的图片文件名', 400);
  const actor = requireSpaceAccess(req, spaceId, 'read');
  const validSpace = db.prepare("SELECT id FROM spaces WHERE id=? AND kind NOT IN ('shared','guest')").get(spaceId);
  if (!validSpace) throw fail('空间不存在', 404);
  const visible = taskVisibility(actor);
  const shared = IS_TEAM ? `(${sharedTurn()} AND EXISTS (
   SELECT 1 FROM web_threads wt WHERE wt.shared=1 AND wt.id=json_extract(tasks.origin,'$.webThread')
    AND wt.space_id=tasks.space_id AND wt.space_id IN (SELECT id FROM spaces WHERE ${TEAM_SPACE})))` : '0';
  const linked = db.prepare(`SELECT 1 FROM tasks WHERE space_id=? AND (${visible.sql} OR ${shared})
    AND json_extract(tasks.origin,'$.webImages') IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(tasks.origin,'$.webImages') img
                WHERE json_extract(img.value,'$.url')=?) LIMIT 1`)
   .get(spaceId, ...visible.params, webUploadUrl(spaceId, fileName));
  if (!linked) throw fail('图片不存在', 404);
  const dir = webUploadDir(spaceId);
  const fullPath = join(dir, fileName);
  if (!existsSync(fullPath)) throw fail('图片不存在', 404);
  const ext = fileName.split('.').pop() || 'png';
  reply.header('Content-Type', EXT_MIME[ext] || 'application/octet-stream');
  reply.header('Cache-Control', 'private, no-store');
  return reply.send(readFileIn([dir], fullPath, MAX_WEB_IMAGE_BYTES));
 });
}
