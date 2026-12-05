import { useEffect, useState } from 'react';
import { request } from '../api';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, Note } from '../components/ui';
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
    <Card title={f.title} subtitle={f.note || f.name} actions={f.missing.length ? <Badge tone="warn" dot>待填写</Badge> : <Badge tone="ok" dot>已填写</Badge>}>
      <form className="form" autoComplete="off" onSubmit={e => { e.preventDefault(); void act(() => request<View>(`/secrets/${f.name}`, 'PUT', form)); }}>
        <div className="form-grid">
          {f.fields.map(x => (
            <Field key={x.key} label={x.label + (x.required ? '' : '（可选）')} hint={x.help}>
              <input type={x.secret ? 'password' : 'text'} autoComplete={x.secret ? 'new-password' : 'off'} spellCheck={false} value={form[x.key] ?? ''}
                placeholder={x.secret && x.saved ? '已保存，留空不改' : x.placeholder || ''} onChange={e => setForm({ ...form, [x.key]: e.target.value })} />
            </Field>
          ))}
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
        {ok && <Note tone="ok">已保存</Note>}
        <div className="button-row">
          <Button type="submit" busy={busy}>保存</Button>
          <Button type="button" variant="secondary" busy={busy} onClick={() => { if (window.confirm(`删除凭据「${f.title}」？用到它的扩展会停止工作。`)) void act(() => request<View>(`/secrets/${f.name}`, 'DELETE')); }}>删除</Button>
        </div>
      </form>
    </Card>
  );
}

export function Secrets() {
  const [v, setV] = useState<View | null>(null), [error, setError] = useState('');
  useEffect(() => { request<View>('/secrets').then(setV).catch(e => setError(String(e?.message || e))); }, []);
  if (error) return <Card title="凭据"><ErrorNote>{error}</ErrorNote></Card>;
  if (!v) return <Card title="凭据"><Loading /></Card>;
  if (!v.secrets.length) return <Card title="凭据"><Empty title="还没有凭据">让 {brand.agent} 接入一个外部服务，它会在这里加好要填的字段。</Empty></Card>;
  return <>{v.secrets.map(f => <SecretForm key={f.name + f.fields.map(x => x.key).join()} f={f} onSaved={setV} />)}</>;
}
