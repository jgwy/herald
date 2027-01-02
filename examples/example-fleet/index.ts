import {createPrivateKey, generateKeyPairSync} from 'node:crypto';
import {credential, db, defineExtension, isTeamMode, listSpaces, readableSpaces, requireRole, saveCredential, writableSpaces} from '@herald/sdk';
import {action, allowedOrigins, createFleet, migrate} from './protocol.ts';

// Fleet is instance-wide. Match the dashboard's unrestricted administrator scope.
function admin(req: unknown, write = false) {
 const actor = requireRole(req, ['owner', 'admin']);
 const spaces = new Set(write ? writableSpaces(actor) : readableSpaces(actor));
 if (listSpaces().some(s => !spaces.has(s.id))) {
  throw Object.assign(new Error('需要完整实例管理权限'), {statusCode: 403});
 }
}

const keyName = 'example-fleet:signing';
let instance: ReturnType<typeof createFleet>;
function fleet() {
 return instance ??= createFleet(db, createPrivateKey(credential('private', keyName)), isTeamMode(), allowedOrigins(process.env.HERALD_FLEET_ORIGINS));
}

export default defineExtension({
 name: 'example-fleet',
 optIn: true,
 migrations: [{version: 1, name: 'create_fleet', up(conn) {
  migrate(conn);
  const {privateKey} = generateKeyPairSync('ed25519');
  saveCredential('private', keyName, privateKey.export({format: 'pem', type: 'pkcs8'}));
 }}],
 schedules: [{id: 'prune', intervalMs: 60_000, run: () => fleet().prune()}],
 routes(app) {
  app.get('/api/example-fleet', async req => {
   admin(req);
   return fleet().snapshot();
  });
  app.post('/api/example-fleet', {bodyLimit: 2048}, async req => {
   admin(req, true);
   const input = action.safeParse(req.body);
   if (!input.success) throw Object.assign(new Error('请核对公钥和确认选项，标题须为单行，最多 100 字且无敏感凭据'), {statusCode: 400});
   await fleet().apply(input.data);
   return {ok: true};
  });
 },
 hookLimits: {bodyLimit: 8192, perMinute: 120},
 hooks(app) {
  app.post('/exchange', async (req, reply) => {
   try {
    const body = fleet().receive((req.body as Buffer).toString());
    return reply.type('application/json').send(body);
   } catch {
    return reply.code(403).send({error: '请求未通过验证'});
   }
  });
 },
});
