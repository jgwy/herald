import {t as msg} from '../../core/i18n/server.ts';
// Owner administration of CLI accounts and keys, and named secrets for self-installed extensions.
// Part of the CLI server (server.ts).
import {randomBytes} from 'node:crypto';
import {db, now, event} from '../../core/store.ts';
import {setCliAccountStatus} from '../../core/tasks/cli-account.ts';
import {cliUserInfo, cliUserPatch} from '../../core/extensions.ts';
import {CLI_ROLES} from '../../core/access/index.ts';
import {findCliAccount} from '../../core/access/who.ts';
import {listSecrets, removeSecret, saveSecret} from '../../core/broker/secrets.ts';
import {clamp, cliUser, fail, issueKey, ownerOnly} from './accounts.ts';
/** Owner administration of CLI accounts and keys, and named secrets. */
export function adminRoutes(app: any) {
 const MAX_DAILY = 500;
 /** Default daily request limit of a tier. */
 const defaultDaily = (role: string) => role === 'visitor' ? 20 : 100;
 /** Columns an extension asked to write for this user (names come from extension code, never from the request). */
 const writeExtraColumns = (id: string, columns: Record<string, any>) => {
  for (const [k, v] of Object.entries(columns)) {
   if (!/^[a-z_]+$/.test(k)) throw fail(msg('Bad column {field}','列名无效：{field}',{field:k}), 500);
   db.prepare(`UPDATE cli_users SET ${k}=? WHERE id=?`).run(v, id);
  }
 };
 // Named secrets for self-installed extensions (core/broker/secrets.ts): set from stdin, so they never pass a model.
 app.get('/api/cli/secrets', async (req: any) => { ownerOnly(cliUser(req)); return listSecrets(); });
 app.post('/api/cli/secrets', async (req: any) => { ownerOnly(cliUser(req)); return saveSecret(req.body?.name, {[String(req.body?.field || 'value')]: req.body?.value}, msg('Owner CLI','本人命令行')); });
 app.delete('/api/cli/secrets/:name', async (req: any) => { ownerOnly(cliUser(req)); return removeSecret(req.params.name, msg('Owner CLI','本人命令行')); });
 app.get('/api/cli/admin/users', async (req: any) => {
  ownerOnly(cliUser(req));
  const users = db.prepare('SELECT * FROM cli_users ORDER BY created').all() as any[];
  return users.map(u => ({
   id: u.id, name: u.name, role: u.role, status: u.status, ...cliUserInfo(u), daily: u.daily, note: u.note, feishu: !!u.open_id, created: u.created,
   keys: (db.prepare('SELECT prefix,label,created,last_used FROM cli_keys WHERE user_id=?').all(u.id) as any[]),
  }));
 });
 app.post('/api/cli/admin/users', async (req: any) => {
  ownerOnly(cliUser(req));
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw fail(msg('Missing name',"缺少名称"), 400);
  if (db.prepare('SELECT id FROM cli_users WHERE name=?').get(name)) throw fail(msg('A user with that name exists',"该用户名已被使用"), 409);
  const role = req.body?.role === undefined ? 'friend' : String(req.body.role);
  if (!CLI_ROLES.includes(role)) throw fail(msg('Role must be one of: {roles}','角色须为以下之一：{roles}',{roles:CLI_ROLES.join(', ')}), 400);
  const id = 'u' + randomBytes(4).toString('hex');
  const daily = clamp(Number(req.body?.daily) || defaultDaily(role), 1, MAX_DAILY);
  db.prepare("INSERT INTO cli_users(id,name,role,status,daily,note,created) VALUES(?,?,?,'active',?,?,?)")
   .run(id, name, role, daily, String(req.body?.note || '').slice(0, 200), now());
  writeExtraColumns(id, cliUserPatch(req.body || {}, {role, roleChanged: false, isNew: true}).columns);
  event('auth', msg('CLI account created: {name} ({role})','命令行用户已创建：{name}（{role}）',{name,role}));
  return {id, name, key: issueKey(id, 'issued')};
 });
 app.patch('/api/cli/admin/users/:id', async (req: any) => {
  ownerOnly(cliUser(req));
  const u = findCliAccount(String(req.params.id)), b = req.body || {};
  if (u.role === 'owner' && b.status && b.status !== 'active') throw fail(msg('The owner account cannot be disabled',"不能停用所有者账号"), 400);
  const status = b.status ? String(b.status) : u.status;
  if (!['active', 'pending', 'revoked'].includes(status)) throw fail(msg('Invalid status',"账号状态无效"), 400);
  const role = b.role === undefined ? u.role : String(b.role);
  if (u.role === 'owner' ? role !== 'owner' : !CLI_ROLES.includes(role)) {
   throw fail(u.role === 'owner' ? msg('The owner\'s role cannot change',"不能更改所有者角色") : msg('Role must be one of: {roles}','角色须为以下之一：{roles}',{roles:CLI_ROLES.join(', ')}), 400);
  }
  // A tier change without explicit limits takes that tier's defaults (visitors: 20 requests a day; extensions reset theirs).
  if (role !== u.role && b.daily === undefined) b.daily = defaultDaily(role);
  const daily = b.daily !== undefined ? clamp(Number(b.daily) || 1, 1, MAX_DAILY) : u.daily;
  const note = b.note !== undefined ? String(b.note).slice(0, 200) : u.note;
  const extra = cliUserPatch(b, {role, roleChanged: role !== u.role, isNew: false});
  await setCliAccountStatus(u.id, status, () => {
   db.prepare('UPDATE cli_users SET role=?,daily=?,note=? WHERE id=?').run(role, daily, note, u.id);
   writeExtraColumns(u.id, extra.columns);
  });
  const roleText = role !== u.role ? msg(', tier {role}','，分组 {role}',{role}) : '';
  const extraText = extra.notes.map(n => '，' + n).join('');
  event('auth', msg('CLI user {name}: {status}{roleText}{extraText}','命令行用户 {name}：{status}{roleText}{extraText}',{name:u.name,status,roleText,extraText}));
  return {id: u.id, status, role};
 });
 app.post('/api/cli/admin/keys', async (req: any) => {
  ownerOnly(cliUser(req));
  const u = findCliAccount(String(req.body?.user || ''));
  if (u.status !== 'active') throw fail(msg('User is not active',"用户尚未启用"), 409);
  return {user: u.name, key: issueKey(u.id, String(req.body?.label || 'issued'))};
 });
 app.delete('/api/cli/admin/keys/:prefix', async (req: any) => {
  ownerOnly(cliUser(req));
  const r = db.prepare('DELETE FROM cli_keys WHERE prefix=?').run(String(req.params.prefix));
  return {deleted: r.changes};
 });
}
