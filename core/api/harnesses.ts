// Dashboard API for harnesses (系统 → 执行器与模型): the order (first available runs new tasks, the rest take over),
// each harness's model connection and its model per task role, and the effort per role. Changes apply to new turns; a
// conversation whose prompt cache is still warm (< 1 h) keeps its model so the cache isn't thrown away.
import {requireRole} from '../auth/guard.ts';
import type {FastifyInstance} from 'fastify';
import {db, event, saveCredential} from '../store.ts';
import {saveCollabSettings} from '../conversation/collab.ts';
import {getLocale, t} from '../i18n/server.ts';
import {localizeChinese} from '../i18n/shared.ts';
import {systemMessage} from '../i18n/errors.ts';
import {EFFORTS, ROLES, denyRolesOf, harnessOf, harnessOrder, harnessDashboard, harnessModel, roleEffort, saveHarnessConnection, setDenyRoles, setHarnessModel, setHarnessOrder, setRoleEffort, taskRoleMeta, type Role} from '../harness.ts';

const fail = (m: string, code = 400) => Object.assign(new Error(m), {statusCode: code});
const ROLE_LABEL: Record<Role, string> = {work: '工作任务', listen: '群聊旁听', light: '后台整理', cli: '成员命令行'};
const EN_ROLE_LABEL: Record<Role, string> = {work: 'Work', listen: 'Group listening', light: 'Background tasks', cli: 'Member CLI'};
const roleLabel = (role: Role) => {
 const locale = getLocale();
 if (locale === 'en') return EN_ROLE_LABEL[role] || taskRoleMeta(role)?.label || role;
 return localizeChinese(ROLE_LABEL[role] || taskRoleMeta(role)?.label || role, locale);
};

export function harnessesView() {
 const {provider, harnesses} = harnessDashboard();
 return {main: provider, order: harnesses.map(h => h.id),
  harnesses: harnesses.map(h => h.reason ? {...h, reason: systemMessage(h.reason)} : h),
  roles: ROLES.map(r => ({id: r, label: roleLabel(r), effort: roleEffort(r)})), efforts: EFFORTS,
  recent7d: db.prepare("SELECT coalesce(nullif(executor,''),'-') executor,COUNT(*) n FROM tasks WHERE created>=? GROUP BY 1").all(new Date(Date.now() - 7 * 864e5).toISOString())};
}

/** body: {order?: string[], efforts?: {role: effort}, models?: {harness: {role: model}}} */
export function updateHarnesses(b: any) {
 const changes: string[] = [];
 if (Array.isArray(b.order) && b.order.join() !== harnessOrder().join()) {
  setHarnessOrder(b.order.map(String));
  changes.push(t('Harness order → ', '执行器顺序 → ') + harnessOrder().join(' → '));
 }
 for (const [id, roles] of Object.entries(b.denyRoles || {}) as [string, any][]) {
  if (!Array.isArray(roles)) throw fail('denyRoles 要是工作类型数组');
  setDenyRoles(id, roles.map(String) as Role[]);
  changes.push(t('{harness} excluded roles — {roles}', '{harness} 排除：{roles}',
   {harness: harnessOf(id)?.label || id, roles: denyRolesOf(id).join('/') || t('None','无')}));
 }
 for (const [role, e] of Object.entries(b.efforts || {}) as [Role, any][]) {
  if (!ROLES.includes(role)) throw fail('没有这个任务类型：' + role);
  if (!EFFORTS.includes(String(e))) throw fail('思考强度只能是 ' + EFFORTS.join(' / '));
  if (e === roleEffort(role)) continue;
  if (role === 'work') saveCollabSettings({workEffort: e}); else setRoleEffort(role, String(e));
  changes.push(t('{role} reasoning effort → {effort}', '{role}的思考强度 → {effort}', {role: roleLabel(role), effort: e}));
 }
 for (const [id, roles] of Object.entries(b.models || {}) as [string, any][]) {
  const h = harnessOf(id); if (!h) throw fail('没有这个执行器：' + id);
  if (!h.models?.perRole) throw fail(`${h.label} 的模型在它的模型连接里设置`);
  for (const [role, m] of Object.entries(roles || {}) as [Role, any][]) {
   const x = String(m).trim(); if (!ROLES.includes(role)) throw fail('没有这个任务类型：' + role);
   if (!(h.models.pattern || /^[A-Za-z0-9._\/:-]{2,80}$/).test(x)) throw fail(`${h.label} 模型名不对：${x}`);
   if (x !== harnessModel(id, role)) {
    setHarnessModel(id, role, x);
    changes.push(t('{harness} {role} → {model}', '{harness} {role}：→ {model}', {harness: h.label, role: roleLabel(role), model: x}));
   }
  }
 }
 if (changes.length) event('config', t('Updated harness settings in the dashboard. ', '本人在看板里改了执行器设置：') + changes.join(t(' · ', '；')));
 return {ok: true, changes, ...harnessesView()};
}

export function harnessRoutes(app: FastifyInstance) {
 app.get('/api/harnesses', async (req: any) => { requireRole(req, ['owner', 'admin']); return harnessesView(); });
 app.put('/api/harnesses', async (req: any) => { requireRole(req, ['owner', 'admin']); return updateHarnesses(req.body || {}); });
 app.put('/api/harnesses/:id/connection', async (req: any) => { requireRole(req, ['owner', 'admin']); saveHarnessConnection(String(req.params.id), req.body || {}, saveCredential); return harnessesView(); });
}
