// Account preferences are stored on the authenticated user. An anonymous
// browser's choice never becomes another person's persisted preference.
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {db, event, getSpace, setUserMeta, setSetting} from '../store.ts';
import {requireRole, requireSpaceAccess} from '../auth/guard.ts';
import {LOCALES, isLocale, negotiateLocale, type Locale} from '../i18n/shared.ts';
import {defaultLocale, getLocale, userLanguages, withLocale, t} from '../i18n/server.ts';
import {localizeError,localizeValidationError} from '../i18n/errors.ts';

export function languageHooks(app: FastifyInstance) {
 app.addHook('onRequest',(req,reply,done)=>{
  const choice = req.url.startsWith('/cli') ? (req.query as any)?.lang : undefined;
  const locale = isLocale(choice) ? choice : negotiateLocale(req.headers['accept-language'], defaultLocale);
  reply.header('Content-Language',locale).header('Vary','Accept-Language');
  withLocale(locale,done);
 });
 app.addHook('preHandler',(req,reply,done)=>{
  const locale = (req as any).actor?.locale || getLocale();
  reply.header('Content-Language',locale);
  withLocale(locale,done);
 });
 app.addHook('preSerialization',async (_req,reply,payload:any)=>{
  if (reply.statusCode<400 || typeof payload?.error!=='string' || payload.code) return payload;
  return {...payload,...localizeError(payload.error,reply.statusCode)};
 });
}

const preference = z.enum(LOCALES).nullable();
const request = z.strictObject({locale:preference.optional(),replyLocale:preference.optional()})
 .refine(v=>v.locale!==undefined || v.replyLocale!==undefined);
export function languageRoutes(app:FastifyInstance) {
 app.put('/api/me/locale',async (req,reply)=>{
  const user = requireRole(req,['owner','admin','member','guest']);
  const data = request.safeParse(req.body);
  if (!data.success) return reply.code(400).send(localizeValidationError(data.error.issues));
  if (!db.prepare("SELECT id FROM users WHERE id=? AND status='active'").get(user.userId))
   return reply.code(403).send({error:'账号不可用'});
  setUserMeta(user.userId,'language',data.data);
  const current = userLanguages(user.userId);
  const locale = current.preference || negotiateLocale(req.headers['accept-language'],defaultLocale);
  reply.header('Content-Language',locale);
  return {locale,defaultLocale,...current};
 });
 app.patch('/api/spaces/:space/locale',async(req,reply)=>{
  requireRole(req,['owner','admin']);
  const spaceId=(req.params as {space:string}).space;
  requireSpaceAccess(req,spaceId,'write');
  if (getSpace(spaceId)?.kind !== 'company') return reply.code(400).send({error:'请选择团队工作空间'});
  const {locale}=z.strictObject({locale:preference}).parse(req.body);
  setSetting('language:'+spaceId,locale);
  event('config',t('Workspace language updated.','工作空间语言已更新'),spaceId);
  return {locale};
 });
}

// One indexed range query per dashboard request, irrespective of space count.
export function workspaceLanguages() {
 const map = new Map<string, Locale>();
 for (const row of db.prepare("SELECT key,value FROM settings WHERE key GLOB 'language:*'").all()) {
  let parsed: unknown;
  try { parsed = JSON.parse(String(row.value)); } catch { continue; }
  if (isLocale(parsed)) map.set(String(row.key).slice(9), parsed);
 }
 return map;
}
