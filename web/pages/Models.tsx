import { useEffect, useState } from 'react';
import { request } from '../api';
import { Button, Card, ErrorNote, Facts, Field, Loading, Note } from '../components/ui';
import { brand } from '../brand';

// 系统 → 执行器: the harnesses (Claude Code, Codex, …) as equal components, from GET /api/harnesses
// (server/models.ts): their order (the first available runs new tasks, the next ones take over), each one's model
// connection and model per task role, and the effort per role. Nothing here names a harness.
type HField = { key: string; label: string; secret?: boolean; type?: 'text' | 'number'; required?: boolean; placeholder?: string; saved: boolean; value?: any };
type Harness = {
  id: string; label: string; description: string; main: boolean; ready: boolean; reason: string | null;
  down: { reason: string; since: string } | null; limitedUntil: string | null; launch: 'host' | 'container';
  perRole: boolean; suggestions: string[]; models: Record<string, string>;
  connection: { kind: string; fields: HField[] } | null; status: Record<string, any>;
};
type View = {
  main: string; order: string[]; harnesses: Harness[]; efforts: string[];
  roles: { id: string; label: string; effort: string }[]; recent7d: { executor: string; n: number }[]; changes?: string[];
};
const EFFORT: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
const ROLE_HINT: Record<string, string> = {
  work: '要动手做的事、长任务', qa: '群里和私聊里的提问', light: '后台整理、没 @ 它的群消息',
  cli: '朋友用 herald 命令行发来的请求', get quiet() { return `群里 24 小时内没有找过 ${brand.agent} 时，先用它判断：静默、简单直接答，或转交给上面的模型`; },
};

function stateText(h: Harness) {
  if (!h.ready) return h.reason || '未配置';
  if (h.down) return `key 被拒（${h.down.reason}），已停用`;
  if (h.limitedUntil) return `额度用完，${new Date(h.limitedUntil).toLocaleString('zh-CN', { hour12: false }).slice(-8, -3)} 恢复`;
  return '可用';
}

function Connection({ h, onSaved }: { h: Harness; onSaved: (v: View) => void }) {
  const [form, setForm] = useState<Record<string, string>>(() => Object.fromEntries((h.connection?.fields || []).map(f => [f.key, f.secret ? '' : String(f.value ?? '')])));
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [ok, setOk] = useState(false);
  if (!h.connection) return null;
  const save = async () => {
    setBusy(true); setError(''); setOk(false);
    try { onSaved(await request<View>(`/harnesses/${h.id}/connection`, 'PUT', form)); setOk(true); }
    catch (e: any) { setError(String(e?.message || e)); } finally { setBusy(false); }
  };
  return (
    <details className="harness-connection">
      <summary>模型连接</summary>
      <div className="model-grid">
        {h.connection.fields.map(f => (
          <Field key={f.key} label={f.label + (f.required ? '' : '（可选）')}>
            <input type={f.secret ? 'password' : f.type === 'number' ? 'number' : 'text'} value={form[f.key] ?? ''} spellCheck={false}
              placeholder={f.secret && f.saved ? '已保存，留空不改' : f.placeholder || ''} onChange={e => setForm({ ...form, [f.key]: e.target.value })} />
          </Field>
        ))}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {ok && <Note tone="ok">已保存</Note>}
      <div className="button-row"><Button onClick={save} busy={busy}>保存连接</Button></div>
    </details>
  );
}

export function Models() {
  const [v, setV] = useState<View | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [models, setModels] = useState<Record<string, Record<string, string>>>({});
  const [efforts, setEfforts] = useState<Record<string, string>>({});
  const [error, setError] = useState(''), [saved, setSaved] = useState<string[] | null>(null), [busy, setBusy] = useState(false);
  const load = (d: View) => {
    setV(d); setOrder(d.order);
    setModels(Object.fromEntries(d.harnesses.filter(h => h.perRole).map(h => [h.id, { ...h.models }])));
    setEfforts(Object.fromEntries(d.roles.map(r => [r.id, r.effort])));
  };
  useEffect(() => { request<View>('/harnesses').then(load).catch(e => setError(String(e?.message || e))); }, []);

  if (error && !v) return <Card title="执行器"><ErrorNote>{error}</ErrorNote></Card>;
  if (!v) return <Card title="执行器"><Loading /></Card>;
  const byId = Object.fromEntries(v.harnesses.map(h => [h.id, h]));
  const move = (i: number, d: number) => { const o = [...order]; const j = i + d; if (j < 0 || j >= o.length) return; [o[i], o[j]] = [o[j], o[i]]; setOrder(o); };
  const save = async () => {
    setBusy(true); setError(''); setSaved(null);
    try { const d = await request<View>('/harnesses', 'PUT', { order, models, efforts }); load(d); setSaved(d.changes || []); }
    catch (e: any) { setError(String(e?.message || e)); } finally { setBusy(false); }
  };

  return (
    <div className="models">
      <Card title="执行器" subtitle="顺序里第一个可用的执行新任务；它额度用完、模型服务出错或误拦时，依次由后面的接手。已经开始的任务留在原执行器，同一对话一小时内沿用上一轮的模型，避免整段上下文重新计费。">
        <Facts items={[
          ['正在用', byId[v.main]?.label || v.main],
          ['近 7 天任务', v.recent7d.map(r => `${byId[r.executor]?.label || r.executor} ${r.n}`).join(' · ') || '—'],
        ]} />
        <ol className="harness-order">
          {order.map((id, i) => {
            const h = byId[id];
            return (
              <li key={id} className={h.ready && !h.down ? '' : 'muted'}>
                <div className="harness-head">
                  <strong>{h.label}</strong> <span className="small muted">{stateText(h)} · {h.launch === 'host' ? '服务器上运行' : '容器里运行'}</span>
                  <span className="harness-move">
                    <button type="button" onClick={() => move(i, -1)} disabled={i === 0} aria-label="上移">↑</button>
                    <button type="button" onClick={() => move(i, 1)} disabled={i === order.length - 1} aria-label="下移">↓</button>
                  </span>
                </div>
                <div className="muted small">{h.description}</div>
                {!h.perRole && <div className="small">模型：{h.models.work || '（未填写）'}</div>}
                <Connection h={h} onSaved={load} />
              </li>
            );
          })}
        </ol>
      </Card>
      <Card title="模型与思考强度" subtitle="按任务类型：思考强度对所有执行器生效；按类型选模型的执行器在这里填模型名，其他执行器的模型在它的模型连接里。">
        {v.harnesses.filter(h => h.perRole).map(h => <datalist key={h.id} id={`models-${h.id}`}>{h.suggestions.map(m => <option key={m} value={m} />)}</datalist>)}
        {v.roles.map(r => (
          <div className="model-row" key={r.id}>
            <div><strong>{r.label}</strong><div className="muted small">{ROLE_HINT[r.id]}</div></div>
            <div>
              {v.harnesses.filter(h => h.perRole).map(h => (
                <Field key={h.id} label={h.label}>
                  <input list={`models-${h.id}`} value={models[h.id]?.[r.id] || ''} spellCheck={false}
                    onChange={e => setModels({ ...models, [h.id]: { ...models[h.id], [r.id]: e.target.value } })} />
                </Field>
              ))}
            </div>
            <select value={efforts[r.id]} onChange={e => setEfforts({ ...efforts, [r.id]: e.target.value })}>
              {v.efforts.map(x => <option key={x} value={x}>{EFFORT[x] || x}（{x}）</option>)}
            </select>
          </div>
        ))}
        {error && <ErrorNote>{error}</ErrorNote>}
        {saved && <Note tone="ok">{saved.length ? `已保存：${saved.join('；')}` : '没有改动'}</Note>}
        <div className="button-row"><Button onClick={save} busy={busy}>保存顺序和模型</Button></div>
        <p className="muted small">模型名要和服务商那边一致，填错的话任务会报错。</p>
      </Card>
    </div>
  );
}
