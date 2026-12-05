import { useEffect, useMemo, useState } from 'react';
import { request } from '../api';
import { tokens } from '../format';
import { brand } from '../brand';
import { Card, Stat, Tabs, Loading, ErrorNote } from '../components/ui';

// Token use by scenario: where Herald's tokens go. Data: GET /api/usage/scenes?days=N (server/usage-scenes.ts).
type Row = { key: string; label: string; tasks: number; tokens: number; fresh: number; cacheRead: number; output: number; usd: number; billed: Billed; avg: number };
type Data = {
  days: number; executors: string[] | null; total: Row;
  scenes: Row[]; bySpace: Row[]; byExecutor: Row[]; harnessLabels?: Record<string, string>;
  byChat: (Row & { mainScene: string })[];
  byDay: ({ day: string } & Record<string, number | string>)[];
  top: { id: string; title: string; sceneLabel: string; chat: string; executor: string; tokens: number; fresh: number; output: number; usd: number; billed: Billed; created: string }[];
  labels: Record<string, string>;
};

// Color follows the scenario, never its rank (validated categorical slots 1–7; the rest fold into a gray 其他).
const GROUPS: { key: string; label: string; color: string; scenes: string[] }[] = [
  { key: 'owner-group', label: '本人在群里', color: '#2a78d6', scenes: ['owner-group'] },
  { key: 'cli', label: '朋友命令行', color: '#eb6834', scenes: ['cli'] },
  { key: 'distill', label: '知识整理', color: '#1baf7a', scenes: ['distill'] },
  { key: 'owner-dm', label: '本人私聊（含命令行）', color: '#eda100', scenes: ['owner-dm'] },
  { key: 'group', label: '群友请求', color: '#e87ba4', scenes: ['group'] },
  { key: 'agent', label: '其他 agent 呼叫', color: '#008300', scenes: ['agent'] },
  { key: 'listen', label: '旁听', color: '#6250d6', scenes: ['listen', 'ambient'] },
  { key: 'other', label: '其他（测试、补交、看板、他人私聊）', color: '#a3a29b', scenes: ['test', 'handoff', 'dashboard', 'dm'] },
];
// Harness names as people say them.
const groupOf = (scene: string) => GROUPS.find(g => g.scenes.includes(scene)) || GROUPS[GROUPS.length - 1];
// tokens: everything incl. cache reads; fresh: new input + output only (cache reads are cheap and inflate long sessions).
type Metric = 'tokens' | 'fresh';
const fmt = (_m: Metric, v: number) => tokens(v);
/** Amounts per currency (ISO code) that metered calls were billed. */
type Billed = Record<string, number>;
/** An amount in its currency, e.g. "¥3.5" or "US$1.2". */
const inCurrency = (amount: number, currency: string, digits = 1) => {
  try { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount); }
  catch { return `${amount.toFixed(digits)} ${currency}`; }
};
const billedText = (billed: Billed, digits = 1) => Object.entries(billed || {}).filter(([, v]) => v).map(([c, v]) => inCurrency(v, c, digits)).join(' + ');
const money = (usd: number, billed: Billed) => [usd ? inCurrency(usd, 'USD') : '', billedText(billed)].filter(Boolean).join(' + ') || '—';
const pct = (v: number, t: number) => (t ? `${((100 * v) / t).toFixed(1)}%` : '—');

function Donut({ parts, metric, total }: { parts: { key: string; label: string; color: string; value: number }[]; metric: Metric; total: number }) {
  const [hover, setHover] = useState<string | null>(null);
  const R = 80, r = 50, C = 100;
  let a0 = -Math.PI / 2;
  const shown = parts.filter(p => p.value > 0);
  const arcs = shown.map(p => {
    const sweep = total ? (p.value / total) * Math.PI * 2 : 0;
    const a1 = a0 + sweep, large = sweep > Math.PI ? 1 : 0;
    const pt = (rad: number, ang: number) => `${C + rad * Math.cos(ang)} ${C + rad * Math.sin(ang)}`;
    // A single 100% slice can't be drawn as one arc; draw it as two halves.
    const d = sweep >= Math.PI * 2 - 1e-6
      ? `M ${pt(R, a0)} A ${R} ${R} 0 1 1 ${pt(R, a0 + Math.PI)} A ${R} ${R} 0 1 1 ${pt(R, a0)} M ${pt(r, a0)} A ${r} ${r} 0 1 0 ${pt(r, a0 + Math.PI)} A ${r} ${r} 0 1 0 ${pt(r, a0)} Z`
      : `M ${pt(R, a0)} A ${R} ${R} 0 ${large} 1 ${pt(R, a1)} L ${pt(r, a1)} A ${r} ${r} 0 ${large} 0 ${pt(r, a0)} Z`;
    a0 = a1;
    return { ...p, d };
  });
  const h = shown.find(p => p.key === hover);
  return (
    <div className="donut-wrap">
      <svg viewBox="0 0 200 200" className="donut" role="img" aria-label="各场景用量占比">
        {arcs.map(p => (
          <path key={p.key} d={p.d} fill={p.color} stroke="var(--surface)" strokeWidth={2}
            opacity={hover && hover !== p.key ? 0.45 : 1}
            onMouseEnter={() => setHover(p.key)} onMouseLeave={() => setHover(null)}>
            <title>{`${p.label}：${fmt(metric, p.value)}（${pct(p.value, total)}）`}</title>
          </path>
        ))}
        <text x={C} y={C - 4} textAnchor="middle" className="donut-value">{h ? pct(h.value, total) : fmt(metric, total)}</text>
        <text x={C} y={C + 14} textAnchor="middle" className="donut-label">{h ? h.label.slice(0, 9) : '合计'}</text>
      </svg>
      <ul className="legend">
        {shown.map(p => (
          <li key={p.key} onMouseEnter={() => setHover(p.key)} onMouseLeave={() => setHover(null)} className={hover === p.key ? 'on' : ''}>
            <span className="swatch" style={{ background: p.color }} />
            <span className="legend-label">{p.label}</span>
            <span className="legend-num">{pct(p.value, total)}</span>
            <span className="legend-num muted">{fmt(metric, p.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DayBars({ data }: { data: Data }) {
  const [hover, setHover] = useState<number | null>(null);
  const days = data.byDay.map(d => {
    const parts = GROUPS.map(g => ({ g, v: g.scenes.reduce((s, k) => s + (Number(d[k]) || 0), 0) }));
    return { day: d.day, parts, total: parts.reduce((s, p) => s + p.v, 0) };
  });
  const max = Math.max(1, ...days.map(d => d.total));
  const W = 640, H = 200, padL = 44, padB = 22, bw = Math.max(4, Math.min(28, (W - padL) / Math.max(1, days.length) - 4));
  const step = (W - padL) / Math.max(1, days.length);
  const ticks = [0, 0.5, 1].map(f => f * max);
  const hd = hover !== null ? days[hover] : null;
  return (
    <div className="daybars">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="每天各场景 token 用量">
        {ticks.map(t => {
          const y = H - padB - (t / max) * (H - padB - 8);
          return <g key={t}><line x1={padL} x2={W} y1={y} y2={y} stroke="var(--border)" strokeWidth={1} /><text x={padL - 6} y={y + 4} textAnchor="end" className="axis">{tokens(t)}</text></g>;
        })}
        {days.map((d, i) => {
          let y = H - padB;
          const x = padL + i * step + (step - bw) / 2;
          return (
            <g key={d.day} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={padL + i * step} y={0} width={step} height={H - padB} fill="transparent" />
              {d.parts.filter(p => p.v > 0).map(p => {
                const h = (p.v / max) * (H - padB - 8);
                y -= h;
                return <rect key={p.g.key} x={x} y={y} width={bw} height={Math.max(0, h - 1)} rx={1.5} fill={p.g.color} opacity={hover !== null && hover !== i ? 0.5 : 1} />;
              })}
              {(i % Math.ceil(days.length / 10) === 0 || i === days.length - 1) && <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="axis">{d.day.slice(5)}</text>}
            </g>
          );
        })}
      </svg>
      <div className="daybars-tip">
        {hd ? (
          <><strong>{hd.day}</strong> 共 {tokens(hd.total)} · {hd.parts.filter(p => p.v > 0).sort((a, b) => b.v - a.v).map(p => `${p.g.label} ${tokens(p.v)}`).join(' · ')}</>
        ) : <span className="muted">把鼠标移到柱子上看当天明细</span>}
      </div>
    </div>
  );
}

export function UsageScenes() {
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const [metric, setMetric] = useState<Metric>('tokens');
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  // Harness filter: none ticked = all; tick any one, two or more to see just those combined.
  const [picked, setPicked] = useState<string[]>([]);
  const [harnesses, setHarnesses] = useState<{ key: string; tokens: number }[]>([]);
  useEffect(() => {
    let live = true;
    setError('');
    setLoading(true);
    const q = picked.length ? `&executors=${encodeURIComponent(picked.join(','))}` : '';
    request<Data>(`/usage/scenes?days=${days}${q}`).then(d => { if (live) { setData(d); setHarnesses(d.byExecutor.map(e => ({ key: e.key, tokens: e.tokens }))); } }).catch(e => { if (live) setError(String(e?.message || e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [days, picked.join(',')]);

  const parts = useMemo(() => !data ? [] : GROUPS.map(g => ({
    key: g.key, label: g.label, color: g.color,
    value: data.scenes.filter(s => g.scenes.includes(s.key)).reduce((sum, s) => sum + (metric === 'fresh' ? s.fresh + s.output : s.tokens), 0),
  })), [data, metric]);

  const harnessName = (k: string) => data?.harnessLabels?.[k] || k;
  // The filters stay on screen whatever happens below them (an error used to replace them, leaving only a reload).
  if (!data) return <Card title="按场景看用量">{error ? <ErrorNote>{error}</ErrorNote> : <Loading />}</Card>;
  const total = metric === 'fresh' ? data.total.fresh + data.total.output : data.total.tokens;
  const t = data.total;

  return (
    <>
      <div className="scene-controls">
        <Tabs value={days} onChange={setDays} options={[{ value: '7', label: '近 7 天' }, { value: '30', label: '近 30 天' }, { value: '90', label: '近 90 天' }]} />
        <Tabs value={metric} onChange={setMetric} options={[{ value: 'tokens', label: '全部 token' }, { value: 'fresh', label: '去掉缓存读取' }]} />
        <div className="harness-pick" role="group" aria-label="按 harness 筛选">
          <span className="muted">Harness</span>
          {harnesses.map(h => (
            <label key={h.key} className={picked.includes(h.key) ? 'on' : ''}>
              <input type="checkbox" checked={picked.includes(h.key)} onChange={e => setPicked(p => e.target.checked ? [...p, h.key] : p.filter(x => x !== h.key))} />
              {harnessName(h.key)} <span className="muted">{tokens(h.tokens)}</span>
            </label>
          ))}
          {picked.length > 0 && <button type="button" className="link-btn" onClick={() => setPicked([])}>全部</button>}
        </div>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading && <p className="muted small">正在读取…</p>}
      <div className="stats">
        <Stat label={`近 ${data.days} 天 token${data.executors ? ` · ${data.executors.map(harnessName).join(' + ')}` : ''}`} value={tokens(t.tokens)} foot={`其中缓存读取 ${pct(t.cacheRead, t.tokens)}`} />
        <Stat label="费用" value={`$${t.usd.toFixed(0)}`} foot={`Claude 按 API 价折合（订阅不按量计费）${billedText(t.billed, 0) ? ` · 按量计费的执行器实付 ${billedText(t.billed, 0)}` : ''}`} />
        <Stat label="有用量的任务" value={String(t.tasks)} foot={`平均每个 ${tokens(t.tokens / Math.max(1, t.tasks))}`} />
        <Stat label="新输入 + 输出" value={tokens(t.fresh + t.output)} foot="真正新增的部分（不含缓存读取）" />
      </div>
      <div className="columns">
        <Card title="各场景占比" subtitle={metric === 'fresh' ? '只算新输入和输出，更接近真实负担' : '含缓存读取；长会话反复读缓存会把数字放大'}>
          <Donut parts={parts} metric={metric} total={total} />
        </Card>
        <Card title="每天用量" subtitle="按场景堆叠（token）">
          <DayBars data={data} />
          <div className="legend legend-row">
            {GROUPS.map(g => <span key={g.key}><span className="swatch" style={{ background: g.color }} />{g.label}</span>)}
          </div>
        </Card>
      </div>
      <Card title="场景明细">
        <div className="table-wrap">
          <table>
            <thead><tr><th>场景</th><th>任务</th><th>token</th><th>占比</th><th>新输入</th><th>缓存读取</th><th>输出</th><th>费用</th><th>平均每任务</th></tr></thead>
            <tbody>
              {data.scenes.map(s => (
                <tr key={s.key}>
                  <td><span className="swatch" style={{ background: groupOf(s.key).color }} />{s.label}</td>
                  <td>{s.tasks}</td><td>{tokens(s.tokens)}</td><td>{pct(s.tokens, t.tokens)}</td><td>{tokens(s.fresh)}</td>
                  <td>{tokens(s.cacheRead)}</td><td>{tokens(s.output)}</td><td>{money(s.usd, s.billed)}</td><td>{tokens(s.avg)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <div className="columns">
        <Card title="用得最多的群和入口">
          <div className="table-wrap">
            <table>
              <thead><tr><th>群 / 入口</th><th>任务</th><th>token</th><th>费用</th><th>主要场景</th></tr></thead>
              <tbody>
                {data.byChat.map(c => (
                  <tr key={c.key}><td>{c.key}</td><td>{c.tasks}</td><td>{tokens(c.tokens)}</td><td>{money(c.usd, c.billed)}</td><td className="muted">{c.mainScene}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <Card title="按空间和执行器">
          <div className="table-wrap">
            <table>
              <thead><tr><th>空间</th><th>任务</th><th>token</th><th>费用</th></tr></thead>
              <tbody>{data.bySpace.map(s => <tr key={s.key}><td>{s.key}</td><td>{s.tasks}</td><td>{tokens(s.tokens)}</td><td>{money(s.usd, s.billed)}</td></tr>)}</tbody>
            </table>
            <table>
              <thead><tr><th>执行器</th><th>任务</th><th>token</th><th>费用</th></tr></thead>
              <tbody>{data.byExecutor.map(s => <tr key={s.key} className={data.executors && !data.executors.includes(s.key) ? 'dim' : ''}><td>{harnessName(s.key)}</td><td>{s.tasks}</td><td>{tokens(s.tokens)}</td><td>{money(s.usd, s.billed)}</td></tr>)}</tbody>
            </table>
          </div>
        </Card>
      </div>
      <Card title="最耗 token 的 15 个任务">
        <div className="table-wrap">
          <table>
            <thead><tr><th>任务</th><th>场景</th><th>群 / 入口</th><th>token</th><th>去掉缓存</th><th>费用</th><th>时间</th></tr></thead>
            <tbody>
              {data.top.map(x => (
                <tr key={x.id}>
                  <td title={x.id}>{x.title}</td><td>{x.sceneLabel}</td><td className="muted">{x.chat}</td><td>{tokens(x.tokens)}</td>
                  <td>{tokens(x.fresh)}</td><td>{money(x.usd, x.billed)}</td><td className="muted">{new Date(x.created).toLocaleString('zh-CN', { timeZone: brand.timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
