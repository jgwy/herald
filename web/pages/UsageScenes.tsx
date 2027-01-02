import { useEffect, useState } from 'react';
import { request } from '../api';
import { formatCount, formatDay, formatMoney, formatRate, formatTime, tokens } from '../format';
import { brand } from '../brand';
import { Card, Stat, Tabs, Loading, ErrorNote } from '../components/ui';

import { useApp } from '../context';
import { createTranslator } from '../i18n';
import messages from '../locales/overview';

const tr = createTranslator(messages);

// Token use by scenario: where Herald's tokens go. Data: GET /api/usage/scenes?days=N (server/usage-scenes.ts).
type Row = { key: string; label: string; tasks: number; tokens: number; fresh: number; cacheRead: number; cacheHitRate?: number | null; output: number; usd: number; billed: Billed; avg: number };
type Data = {
  days: number; executors: string[] | null; total: Row;
  scenes: Row[]; bySpace: Row[]; byExecutor: Row[]; harnessLabels?: Record<string, string>;
  byChat: (Row & { mainScene: string })[];
  byDay: ({ day: string } & Record<string, number | string>)[];
  top: { id: string; title: string; scene?: string; sceneLabel: string; chat: string; executor: string; tokens: number; fresh: number; output: number; usd: number; billed: Billed; created: string }[];
  labels: Record<string, string>;
};

// Color follows the scenario, never its rank (validated categorical slots 1–7; the rest fold into gray).
const GROUPS: { key: string; label: string; color: string; scenes: string[] }[] = [
  { key: 'owner-group', get label() { return tr('ownerGroup'); }, color: '#2a78d6', scenes: ['owner-group'] },
  { key: 'cli', get label() { return tr('memberCli'); }, color: '#eb6834', scenes: ['cli'] },
  { key: 'distill', get label() { return tr('distill'); }, color: '#1baf7a', scenes: ['distill'] },
  { key: 'owner-dm', get label() { return tr('ownerDm'); }, color: '#eda100', scenes: ['owner-dm'] },
  { key: 'group', get label() { return tr('memberGroup'); }, color: '#e87ba4', scenes: ['group'] },
  { key: 'agent', get label() { return tr('agentCalls'); }, color: '#008300', scenes: ['agent'] },
  { key: 'listen', get label() { return tr('listen'); }, color: '#6250d6', scenes: ['listen', 'ambient'] },
  { key: 'other', get label() { return tr('others'); }, color: '#a3a29b', scenes: ['test', 'handoff', 'dashboard', 'dm'] },
];
const groupOf = (scene: string) => GROUPS.find(g => g.scenes.includes(scene)) || GROUPS[GROUPS.length - 1];
// The API returns stable scenario keys, with labels alone on older chat and task rows.
function scenarioName(key: string, fallback: string) {
  switch (key) {
    case 'listen': return tr('mentions', { agent: brand.agent });
    case 'ambient': case 'handoff': case 'dashboard': case 'test': case 'dm': return tr(key);
    default: return GROUPS.find(g => g.key === key)?.label || fallback;
  }
}

function sourceName(source: string) {
  for (const key of ['dashboard', 'privateChat', 'distill', 'other'] as const) {
    if (source === messages[key][1]) return tr(key);
  }
  const prefix = messages.cliEntry[1].split('{name}')[0];
  if (!source.startsWith(prefix)) return source;
  const name = source.slice(prefix.length);
  return tr('cliEntry', { name: name === messages.friend[1] ? tr('friend') : name });
}

// tokens: everything incl. cache reads; fresh: new input + output only (cache reads are cheap and inflate long sessions).
type Metric = 'tokens' | 'fresh';
const fmt = (_m: Metric, v: number) => tokens(v);
/** Amounts per currency (ISO code) that metered calls were billed. */
type Billed = Record<string, number>;
const billedText = (billed: Billed, digits = 1) => Object.entries(billed || {}).filter(([, v]) => v).map(([c, v]) => formatMoney(v, c, digits)).join(' + ');
const money = (usd: number, billed: Billed) => [usd ? formatMoney(usd, 'USD', 1) : '', billedText(billed)].filter(Boolean).join(' + ') || '—';
const pct = (v: number, t: number) => (t ? formatRate(v / t) : '—');
const hitPct = (r: { cacheHitRate?: number | null; fresh: number; cacheRead: number }) => {
  if (typeof r.cacheHitRate === 'number' && Number.isFinite(r.cacheHitRate)) return formatRate(r.cacheHitRate);
  const denom = r.fresh + r.cacheRead;
  return denom > 0 ? formatRate(r.cacheRead / denom) : '—';
};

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
      <svg viewBox="0 0 200 200" className="donut" role="img" aria-label={tr('shareChart')}>
        {arcs.map(p => (
          <path key={p.key} d={p.d} fill={p.color} stroke="var(--surface)" strokeWidth={2}
            opacity={hover && hover !== p.key ? 0.45 : 1}
            onMouseEnter={() => setHover(p.key)} onMouseLeave={() => setHover(null)}>
            <title>{tr('portion', { label: p.label, value: fmt(metric, p.value), share: pct(p.value, total) })}</title>
          </path>
        ))}
        <text x={C} y={C - 4} textAnchor="middle" className="donut-value">{h ? pct(h.value, total) : fmt(metric, total)}</text>
        <text x={C} y={C + 14} textAnchor="middle" className="donut-label">{h ? h.label.length > 10 ? h.label.slice(0, 9) + '…' : h.label : tr('total')}</text>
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
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={tr('dayChart')}>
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
              {(i % Math.ceil(days.length / 10) === 0 || i === days.length - 1) && <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="axis">{formatDay(d.day, true)}</text>}
            </g>
          );
        })}
      </svg>
      <div className="daybars-tip">
        {hd ? (
          <><strong>{formatDay(hd.day)}</strong> {tr('dayTotal', { value: tokens(hd.total) })} · {hd.parts.filter(p => p.v > 0).sort((a, b) => b.v - a.v).map(p => `${p.g.label} ${tokens(p.v)}`).join(' · ')}</>
        ) : <span className="muted">{tr('hoverHint')}</span>}
      </div>
    </div>
  );
}

export function UsageScenes() {
  const { spaceName } = useApp();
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

  const parts = !data ? [] : GROUPS.map(g => ({
    key: g.key, label: g.label, color: g.color,
    value: data.scenes.filter(s => g.scenes.includes(s.key)).reduce((sum, s) => sum + (metric === 'fresh' ? s.fresh + s.output : s.tokens), 0),
  }));

  const harnessName = (k: string) => k === 'direct' ? tr('direct') : data?.harnessLabels?.[k] || k;
  // Keep the filters available when a query fails.
  if (!data) return <Card title={tr('byScenario')}>{error ? <ErrorNote>{error}</ErrorNote> : <Loading />}</Card>;
  const total = metric === 'fresh' ? data.total.fresh + data.total.output : data.total.tokens;
  const t = data.total;
  const billed = billedText(t.billed, 0);
  const labels = new Map(Object.entries(data.labels || {}).map(([key, label]) => [label, scenarioName(key, label)]));
  for (const scene of data.scenes) labels.set(scene.label, scenarioName(scene.key, scene.label));

  return (
    <>
      <div className="scene-controls">
        <Tabs value={days} onChange={setDays} options={(['7', '30', '90'] as const).map(value => ({ value, label: tr('lastDays', { days: value }) }))} />
        <Tabs value={metric} onChange={setMetric} options={[{ value: 'tokens', label: tr('allTokens') }, { value: 'fresh', label: tr('excludingCache') }]} />
        <div className="harness-pick" role="group" aria-label={tr('harnessFilter')}>
          <span className="muted">{tr('harness')}</span>
          {harnesses.map(h => (
            <label key={h.key} className={picked.includes(h.key) ? 'on' : ''}>
              <input type="checkbox" checked={picked.includes(h.key)} onChange={e => setPicked(p => e.target.checked ? [...p, h.key] : p.filter(x => x !== h.key))} />
              {harnessName(h.key)} <span className="muted">{tokens(h.tokens)}</span>
            </label>
          ))}
          {picked.length > 0 && <button type="button" className="link-btn" onClick={() => setPicked([])}>{tr('all')}</button>}
        </div>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading && <p className="muted small">{tr('loading')}</p>}
      <div className="stats">
        <Stat label={tr('tokenPeriod', { days: data.days }) + (data.executors ? ' · ' + data.executors.map(harnessName).join(' + ') : '')} value={tokens(t.tokens)} foot={tr('standardHit', { rate: hitPct(t) })} />
        <Stat label={tr('cost')} value={formatMoney(t.usd, 'USD', 0)}
          foot={tr('subscriptionEstimate') + (billed ? ' · ' + tr('metered', { amount: billed }) : '')} />
        <Stat label={tr('meteredTasks')} value={formatCount(t.tasks)} foot={tr('average', { value: tokens(t.tokens / Math.max(1, t.tasks)) })} />
        <Stat label={tr('newTokens')} value={tokens(t.fresh + t.output)} foot={tr('newHint')} />
      </div>
      <div className="columns">
        <Card title={tr('shareTitle')} subtitle={metric === 'fresh' ? tr('freshHint') : tr('readsHint')}>
          <Donut parts={parts} metric={metric} total={total} />
        </Card>
        <Card title={tr('dailyUsage')} subtitle={tr('stacked')}>
          <DayBars data={data} />
          <div className="legend legend-row">
            {GROUPS.map(g => <span key={g.key}><span className="swatch" style={{ background: g.color }} />{g.label}</span>)}
          </div>
        </Card>
      </div>
      <Card title={tr('scenarioDetails')}>
        <div className="table-wrap">
          <table>
            <thead><tr><th>{tr('scenario')}</th><th>{tr('tasks')}</th><th>{tr('tokenLabel')}</th><th>{tr('share')}</th><th>{tr('fresh')}</th><th>{tr('cacheRead')}</th><th>{tr('hitRate')}</th><th>{tr('output')}</th><th>{tr('cost')}</th><th>{tr('perTask')}</th></tr></thead>
            <tbody>
              {data.scenes.map(s => (
                <tr key={s.key}>
                  <td><span className="swatch" style={{ background: groupOf(s.key).color }} />{scenarioName(s.key, s.label)}</td>
                  <td>{formatCount(s.tasks)}</td><td>{tokens(s.tokens)}</td><td>{pct(s.tokens, t.tokens)}</td><td>{tokens(s.fresh)}</td>
                  <td>{tokens(s.cacheRead)}</td><td>{hitPct(s)}</td><td>{tokens(s.output)}</td><td>{money(s.usd, s.billed)}</td><td>{tokens(s.avg)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <div className="columns">
        <Card title={tr('topSources')}>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{tr('source')}</th><th>{tr('tasks')}</th><th>{tr('tokenLabel')}</th><th>{tr('cost')}</th><th>{tr('primaryScenario')}</th></tr></thead>
              <tbody>
                {data.byChat.map(c => (
                  <tr key={c.key}><td>{sourceName(c.key)}</td><td>{formatCount(c.tasks)}</td><td>{tokens(c.tokens)}</td><td>{money(c.usd, c.billed)}</td><td className="muted">{labels.get(c.mainScene) || c.mainScene}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <Card title={tr('byWorkspace')}>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{tr('workspace')}</th><th>{tr('tasks')}</th><th>{tr('tokenLabel')}</th><th>{tr('cost')}</th></tr></thead>
              <tbody>{data.bySpace.map(s => <tr key={s.key}><td>{spaceName(s.key)}</td><td>{formatCount(s.tasks)}</td><td>{tokens(s.tokens)}</td><td>{money(s.usd, s.billed)}</td></tr>)}</tbody>
            </table>
            <table>
              <thead><tr><th>{tr('harness')}</th><th>{tr('tasks')}</th><th>{tr('tokenLabel')}</th><th>{tr('cost')}</th></tr></thead>
              <tbody>{data.byExecutor.map(s => <tr key={s.key} className={data.executors && !data.executors.includes(s.key) ? 'dim' : ''}><td>{harnessName(s.key)}</td><td>{formatCount(s.tasks)}</td><td>{tokens(s.tokens)}</td><td>{money(s.usd, s.billed)}</td></tr>)}</tbody>
            </table>
          </div>
        </Card>
      </div>
      <Card title={tr('topTasks')}>
        <div className="table-wrap">
          <table>
            <thead><tr><th>{tr('task')}</th><th>{tr('scenario')}</th><th>{tr('source')}</th><th>{tr('tokenLabel')}</th><th>{tr('withoutCache')}</th><th>{tr('cost')}</th><th>{tr('time')}</th></tr></thead>
            <tbody>
              {data.top.map(x => (
                <tr key={x.id}>
                  <td title={x.id}>{x.title}</td><td>{x.scene ? scenarioName(x.scene, x.sceneLabel) : labels.get(x.sceneLabel) || x.sceneLabel}</td><td className="muted">{sourceName(x.chat)}</td><td>{tokens(x.tokens)}</td>
                  <td>{tokens(x.fresh)}</td><td>{money(x.usd, x.billed)}</td><td className="muted">{formatTime(x.created)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
