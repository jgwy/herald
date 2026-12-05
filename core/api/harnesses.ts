// Dashboard API for harnesses (系统 → 执行器与模型): the order (first available runs new tasks, the rest take over),
// each harness's model connection and its model per task role, and the effort per role. Changes apply to new turns; a
// conversation whose prompt cache is still warm (< 1 h) keeps its model so the cache isn't thrown away.
import type {FastifyInstance} from 'fastify';
import {db, event, saveCredential} from '../store.ts';
import {saveCollabSettings} from '../conversation/collab.ts';
import {EFFORTS, ROLES, harnessOf, harnessOrder, harnessView, harnessModel, mainHarness, roleEffort, saveHarnessConnection, setHarnessModel, setHarnessOrder, setRoleEffort, type Role} from '../harness.ts';

const fail = (m: string, code = 400) => Object.assign(new Error(m), {statusCode: code});
const ROLE_LABEL: Record<Role, string> = {work: '工作任务', qa: '问答', light: '知识整理和旁听', cli: '朋友命令行', quiet: '旁听（不活跃的群）'};

export function harnessesView() {
 return {main: mainHarness(), order: harnessOrder(), harnesses: harnessView(),
  roles: ROLES.map(r => ({id: r, label: ROLE_LABEL[r], effort: roleEffort(r)})), efforts: EFFORTS,
  recent7d: db.prepare("SELECT coalesce(nullif(executor,''),'-') executor,COUNT(*) n FROM tasks WHERE created>=? GROUP BY 1").all(new Date(Date.now() - 7 * 864e5).toISOString())};
}

/** body: {order?: string[], efforts?: {role: effort}, models?: {harness: {role: model}}} */
export function updateHarnesses(b: any) {
 const changes: string[] = [];
 if (Array.isArray(b.order) && b.order.join() !== harnessOrder().join()) { setHarnessOrder(b.order.map(String)); changes.push('执行器顺序 → ' + harnessOrder().join(' → ')); }
 for (const [role, e] of Object.entries(b.efforts || {}) as [Role, any][]) {
  if (!ROLES.includes(role)) throw fail('没有这个任务类型：' + role);
  if (!EFFORTS.includes(String(e))) throw fail('思考强度只能是 ' + EFFORTS.join(' / '));
  if (e === roleEffort(role)) continue;
  if (role === 'work' || role === 'qa') saveCollabSettings({[role + 'Effort']: e}); else setRoleEffort(role, String(e));
  changes.push(`${ROLE_LABEL[role]}的思考强度 → ${e}`);
 }
 for (const [id, roles] of Object.entries(b.models || {}) as [string, any][]) {
  const h = harnessOf(id); if (!h) throw fail('没有这个执行器：' + id);
  if (!h.models?.perRole) throw fail(`${h.label} 的模型在它的模型连接里设置`);
  for (const [role, m] of Object.entries(roles || {}) as [Role, any][]) {
   const x = String(m).trim(); if (!ROLES.includes(role)) throw fail('没有这个任务类型：' + role);
   if (!(h.models.pattern || /^[A-Za-z0-9._\/:-]{2,80}$/).test(x)) throw fail(`${h.label} 模型名不对：${x}`);
   if (x !== harnessModel(id, role)) { setHarnessModel(id, role, x); changes.push(`${h.label} ${ROLE_LABEL[role]}：→ ${x}`); }
  }
 }
 if (changes.length) event('config', '本人在看板里改了执行器设置：' + changes.join('；'));
 return {ok: true, changes, ...harnessesView()};
}

export function harnessRoutes(app: FastifyInstance) {
 app.get('/api/harnesses', async () => harnessesView());
 app.put('/api/harnesses', async (req: any) => updateHarnesses(req.body || {}));
 app.put('/api/harnesses/:id/connection', async (req: any) => { saveHarnessConnection(String(req.params.id), req.body || {}, saveCredential); return harnessesView(); });
}
