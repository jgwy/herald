import type {FastifyInstance} from 'fastify';
import {extensions} from '../extension-loader.ts';
import {extensionReady} from '../extension-start.ts';

const PATH = '/api/auth/avatar';
const MAX_BYTES = 512 * 1024;

function source() {
 return extensions.find(e => typeof e.publicAvatar === 'function' && extensionReady(e));
}

export function publicAvatarUrl() {
 return source() ? PATH : '';
}

// Only raster formats, identified from the bytes. The provider controls neither the MIME type nor response headers.
function imageType(data: Buffer) {
 if (data.length >= 57 && data.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
  && data.subarray(-12).toString('hex') === '0000000049454e44ae426082') return 'image/png';
 if (data.length >= 20 && data.subarray(0, 3).toString('hex') === 'ffd8ff' && data.readUInt16BE(data.length - 2) === 0xffd9) return 'image/jpeg';
 if (data.length >= 20 && data.toString('latin1', 0, 4) === 'RIFF' && data.readUInt32LE(4) === data.length - 8
  && /^WEBPVP8[ LX]$/.test(data.toString('latin1', 8, 16))) return 'image/webp';
 return null;
}

export function avatarRoutes(app: FastifyInstance) {
 app.get(PATH, async (_req, reply) => {
  const provider = source();
  try {
   const bytes = await provider?.publicAvatar?.();
   if (bytes instanceof Uint8Array && bytes.byteLength <= MAX_BYTES && provider === source()) {
    const data = Buffer.from(bytes);
    const type = imageType(data);
    if (type) return reply.type(type).header('Content-Security-Policy', "default-src 'none'; sandbox")
     .header('Cross-Origin-Resource-Policy', 'same-origin').send(data);
   }
  } catch { /* The dashboard uses a monogram if the avatar is unavailable. */ }
  return reply.code(404).send({error: '暂无头像'});
 });
}
