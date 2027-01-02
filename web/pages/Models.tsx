import { useEffect, useState, type ComponentType } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { request } from '../api';
import { Badge, Button, Card, ErrorNote, Facts, Field, Loading, Note, Select } from '../components/ui';
import { hasAdminView, useApp } from '../context';
import { harnessConnectorComponent, harnessConnectorIds } from '../extensions';
import { ExecutionProfiles } from './ExecutionProfiles';
import { partitionSpaceConnectors } from '../lib/harness-connectors';
import { formatCount, formatTime, type Tone } from '../format';
import { tr, harnessLabel, effortLabel, modelText, roleLabel, summarizeChange } from '../lib/model-text';

type HField = {
  key: string;
  label: string;
  secret?: boolean;
  type?: 'text' | 'number';
  required?: boolean;
  placeholder?: string;
  saved: boolean;
  value?: any;
};

type Harness = {
  id: string;
  label: string;
  description: string;
  main: boolean;
  ready: boolean;
  reason: string | null;
  down: { reason: string; since: string } | null;
  limitedUntil: string | null;
  launch: 'host' | 'container';
  perRole: boolean;
  suggestions: string[];
  models: Record<string, string>;
  connection: { kind: string; fields: HField[] } | null;
  status: Record<string, any>;
};

type View = {
  main: string;
  order: string[];
  harnesses: Harness[];
  efforts: string[];
  roles: { id: string; label: string; effort: string }[];
  recent7d: { executor: string; n: number }[];
  changes?: string[];
};

const roleHints = { work: 'workHint', listen: 'listenHint', light: 'lightHint', cli: 'cliHint' } as const;

function harnessStatus(h: Harness): { label: string; tone: Tone } {
  if (!h.ready) return { label: modelText(h.reason) || tr('notConfigured'), tone: 'muted' };
  if (h.down) return { label: tr('harnessError', { reason: h.down.reason }), tone: 'bad' };
  if (h.limitedUntil) {
    const until = formatTime(h.limitedUntil);
    return { label: tr('quotaReached', { time: until }), tone: 'warn' };
  }
  return { label: tr('available'), tone: 'ok' };
}

function Connection({ h, onSaved }: { h: Harness; onSaved: (v: View) => void }) {
  const [form, setForm] = useState<Record<string, string>>(() =>
    Object.fromEntries((h.connection?.fields || []).map(f => [f.key, f.secret ? '' : String(f.value ?? '')])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ok, setOk] = useState(false);

  if (!h.connection) return null;
  const save = async () => {
    setBusy(true);
    setError('');
    setOk(false);
    try {
      onSaved(await request<View>(`/harnesses/${h.id}/connection`, 'PUT', form));
      setOk(true);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="harness-connection">
      <summary>{tr('connectionSettings')}</summary>
      <div className="model-grid">
        {h.connection.fields.map(f => (
          <Field key={f.key} label={f.required ? modelText(f.label) : tr('optional', { label: modelText(f.label) })}>
            <input
              type={f.secret ? 'password' : f.type === 'number' ? 'number' : 'text'}
              value={form[f.key] ?? ''}
              spellCheck={false}
              placeholder={f.secret && f.saved ? tr('keepSaved') : f.placeholder || ''}
              onChange={e => setForm({ ...form, [f.key]: e.target.value })}
            />
          </Field>
        ))}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {ok && <Note tone="ok">{tr('connectionSaved')}</Note>}
      <div className="button-row">
        <Button small onClick={() => void save()} busy={busy}>{tr('saveConnection')}</Button>
      </div>
    </details>
  );
}

export function Models() {
  const { state, spaces } = useApp();
  const actor = state.actor;
  const owner = actor?.role === 'owner' && actor.adminView && state.spaces.every(s => actor.writableSpaces.includes(s.id));
  const canManageHarnesses = hasAdminView(state);
  const [v, setV] = useState<View | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [models, setModels] = useState<Record<string, Record<string, string>>>({});
  const [efforts, setEfforts] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (d: View) => {
    setV(d);
    const seen = new Set(d.order);
    // Include any registered harness even if not yet listed in saved order.
    const fullOrder = [...d.order, ...d.harnesses.map(h => h.id).filter(id => !seen.has(id))];
    setOrder(fullOrder);
    setModels(Object.fromEntries(d.harnesses.filter(h => h.perRole).map(h => [h.id, { ...h.models }])));
    setEfforts(Object.fromEntries(d.roles.map(r => [r.id, r.effort])));
  };

  useEffect(() => {
    request<View>('/harnesses').then(load).catch(e => setError(String(e?.message || e)));
  }, []);

  if (error && !v) return <Card title={tr('harnesses')}><ErrorNote>{error}</ErrorNote></Card>;
  if (!v) return <Card title={tr('harnesses')}><Loading /></Card>;

  const byId = Object.fromEntries(v.harnesses.map(h => [h.id, h]));
  const privateSpace = spaces.find(s => s.kind === 'private');
  const harnessAccountCards = canManageHarnesses && privateSpace
    ? partitionSpaceConnectors(privateSpace, harnessConnectorIds(state)).harnessConnectors
        .map(cid => [cid, harnessConnectorComponent(state, cid)] as const)
        .filter((x): x is [string, ComponentType<{ space: string }>] => Boolean(x[1]))
    : [];
  const move = (i: number, d: number) => {
    const next = [...order];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    setOrder(next);
  };

  const save = async () => {
    setBusy(true);
    setError('');
    setSaved(null);
    try {
      const d = await request<View>('/harnesses', 'PUT', { order, models, efforts });
      load(d);
      setSaved(d.changes || []);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="models">
      {owner && <ExecutionProfiles roles={v.roles} efforts={v.efforts} />}
      <Card
        title={tr('registeredHarnesses')}
        subtitle={tr('harnessPriority')}
      >
        <Facts
          items={[
            [tr('currentPrimary'), harnessLabel(byId[v.main]?.label) || v.main],
            [tr('recentTasks'), v.recent7d.map(r => `${harnessLabel(byId[r.executor]?.label) || r.executor} ${formatCount(r.n)}`).join(' · ') || '—'],
          ]}
        />
        <div className="harness-cards">
          {order.map((id, i) => {
            const h = byId[id];
            if (!h) return null;
            const st = harnessStatus(h);
            const isPrimary = id === v.main;
            const isDim = !h.ready || Boolean(h.down);
            return (
              <div
                key={id}
                className={`harness-card${isPrimary ? ' is-primary' : ''}${isDim ? ' is-dim' : ''}`}
              >
                <div className="harness-card-head">
                  <div className="harness-title-group">
                    <span className="harness-rank">{i + 1}</span>
                    <strong>{harnessLabel(h.label)}</strong>
                    {isPrimary && <Badge tone="info">{tr('primary')}</Badge>}
                    <Badge tone={st.tone} dot>{st.label}</Badge>
                    <Badge>{h.launch === 'host' ? tr('host') : tr('container')}</Badge>
                  </div>
                  <div className="harness-actions">
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => move(i, -1)}
                      disabled={i === 0}
                      title={tr('increasePriority')}
                      aria-label={tr('raiseNamedHarness', { name: harnessLabel(h.label) })}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => move(i, 1)}
                      disabled={i === order.length - 1}
                      title={tr('decreasePriority')}
                      aria-label={tr('lowerNamedHarness', { name: harnessLabel(h.label) })}
                    >
                      <ArrowDown size={13} />
                    </button>
                  </div>
                </div>
                <div className="muted small">{modelText(h.description)}</div>
                {!h.perRole && (
                  <div className="small">{tr('defaultModel')}<span className="mono">{h.models.work || tr('unset')}</span></div>
                )}
                <Connection h={h} onSaved={load} />
              </div>
            );
          })}
        </div>
      </Card>

      {harnessAccountCards.length > 0 && privateSpace && (
        <section>
          <h2 className="group-title">{tr('harnessAccounts')}</h2>
          <p className="muted small" style={{ marginBottom: 10 }}>{tr('harnessAccountsHelp')}</p>
          <div className="connectors">
            {harnessAccountCards.map(([cid, CardComp]) => (
              <CardComp key={cid} space={privateSpace.id} />
            ))}
          </div>
        </section>
      )}

      <Card
        title={tr('modelsByRole')}
        subtitle={tr('roleSettings')}
      >
        {v.harnesses.filter(h => h.perRole).map(h => (
          <datalist key={h.id} id={`models-${h.id}`}>
            {h.suggestions.map(m => <option key={m} value={m} />)}
          </datalist>
        ))}
        {v.roles.map(r => (
          <div className="model-row" key={r.id}>
            <div>
              <strong>{roleLabel(r)}</strong>
              <div className="muted small">{Object.hasOwn(roleHints, r.id) && tr(roleHints[r.id as keyof typeof roleHints])}</div>
            </div>
            <div className="model-role-models">
              {v.harnesses.filter(h => h.perRole).map(h => (
                <Field key={h.id} label={harnessLabel(h.label)}>
                  <input
                    list={`models-${h.id}`}
                    value={models[h.id]?.[r.id] || ''}
                    spellCheck={false}
                    onChange={e =>
                      setModels({ ...models, [h.id]: { ...models[h.id], [r.id]: e.target.value } })
                    }
                  />
                </Field>
              ))}
            </div>
            <Field label={tr('effort')}>
              <Select value={efforts[r.id]} onChange={e => setEfforts({ ...efforts, [r.id]: e.target.value })}>
                {v.efforts.map(x => (
                  <option key={x} value={x}>{effortLabel(x)}</option>
                ))}
              </Select>
            </Field>
          </div>
        ))}
        {error && <ErrorNote>{error}</ErrorNote>}
        {saved && <Note tone="ok">{saved.length ? tr('saved') + ' · ' + saved.map(x => summarizeChange(x, v.roles)).join(' · ') : tr('noChanges')}</Note>}
        <div className="button-row" style={{ marginTop: 12 }}>
          <Button onClick={() => void save()} busy={busy}>{tr('saveModels')}</Button>
        </div>
        <p className="muted small" style={{ marginTop: 8 }}>{tr('modelWarning')}</p>
      </Card>
    </div>
  );
}
