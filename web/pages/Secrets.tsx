import { useEffect, useState } from 'react';
import { request } from '../api';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, Note } from '../components/ui';
import { tr } from '../lib/model-text';
import { brand } from '../brand';

// 系统 → 凭据: forms Herald declared itself (owner_config action=secret op=define, core/broker/secrets.ts), filled in here.
type SField = { key: string; label: string; secret: boolean; required: boolean; placeholder?: string; help?: string; saved: boolean; value?: string };
type Form = { name: string; title: string; note: string; updated: string | null; missing: string[]; fields: SField[] };
type View = { secrets: Form[] };

function SecretForm({ f, onSaved }: { f: Form; onSaved: (v: View) => void }) {
  const initial = () => Object.fromEntries(f.fields.map(x => [x.key, x.secret ? '' : x.value || '']));
  const [form, setForm] = useState<Record<string, string>>(initial);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [ok, setOk] = useState(false);
  const act = async (go: () => Promise<View>) => {
    setBusy(true); setError(''); setOk(false);
    try { onSaved(await go()); setForm(x => Object.fromEntries(f.fields.map(y => [y.key, y.secret ? '' : x[y.key] || '']))); setOk(true); }
    catch (e: any) { setError(String(e?.message || e)); } finally { setBusy(false); }
  };
  return (
    <Card title={f.title} subtitle={f.note || f.name} actions={f.missing.length ? <Badge tone="warn" dot>{tr('secretPending')}</Badge> : <Badge tone="ok" dot>{tr('secretReady')}</Badge>}>
      <form className="form" autoComplete="off" onSubmit={e => { e.preventDefault(); void act(() => request<View>(`/secrets/${f.name}`, 'PUT', form)); }}>
        <div className="form-grid">
          {f.fields.map(x => (
            <Field key={x.key} label={x.required ? x.label : tr('optional', { label: x.label })} hint={x.help}>
              <input type={x.secret ? 'password' : 'text'} autoComplete={x.secret ? 'new-password' : 'off'} spellCheck={false} value={form[x.key] ?? ''}
                placeholder={x.secret && x.saved ? tr('keepSaved') : x.placeholder || ''} onChange={e => setForm({ ...form, [x.key]: e.target.value })} />
            </Field>
          ))}
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
        {ok && <Note tone="ok">{tr('saved')}</Note>}
        <div className="button-row">
          <Button type="submit" busy={busy}>{tr('save')}</Button>
          <Button type="button" variant="secondary" busy={busy} onClick={() => { if (window.confirm(tr('deleteSecret', { title: f.title }))) void act(() => request<View>(`/secrets/${f.name}`, 'DELETE')); }}>{tr('remove')}</Button>
        </div>
      </form>
    </Card>
  );
}

export function Secrets() {
  const [v, setV] = useState<View | null>(null), [error, setError] = useState('');
  useEffect(() => { request<View>('/secrets').then(setV).catch(e => setError(String(e?.message || e))); }, []);
  if (error) return <Card title={tr('secrets')}><ErrorNote>{error}</ErrorNote></Card>;
  if (!v) return <Card title={tr('secrets')}><Loading /></Card>;
  if (!v.secrets.length) return <Card title={tr('secrets')}><Empty title={tr('noSecrets')}>{tr('newSecretHint', { agent: brand.agent })}</Empty></Card>;
  return <>{v.secrets.map(f => <SecretForm key={f.name + f.fields.map(x => x.key).join()} f={f} onSaved={setV} />)}</>;
}
