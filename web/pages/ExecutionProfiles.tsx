import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { request } from '../api';
import { Badge, Button, Card, Checkbox, Dialog, ErrorNote, Field, Loading, Note, useBusy, Select } from '../components/ui';
import { getLocale } from '../i18n';
import { tr, harnessLabel, effortLabel, modelText, roleLabel, joinList } from '../lib/model-text';
import { formatTime } from '../format';

type Provider = { id: string; protocol: string; endpoint: string; enabled?: boolean };
const prices = ['inputPrice', 'outputPrice', 'cachePrice', 'cacheWritePrice'] as const;
type Profile = {
  id: string; provider: string; harness: string; model: string; enabled?: boolean;
  roles?: string[]; spaces?: string[]; effort?: string; currency?: string; cacheTtlMs?: number;
} & Partial<Record<typeof prices[number], number>>;
type Config = { providers: Provider[]; profiles: Profile[] };
type View = {
  revision: string; config: Config; readOnly: boolean; saved: string[];
  disabled: Record<keyof Config, string[]>;
  spaces: { id: string; name: string }[];
  harnesses: { id: string; label: string; protocols: string[] }[];
  status: Record<string, { ready: boolean; reason?: string; limitedUntil?: string }>;
};
type Options = { roles: { id: string; label: string }[]; efforts: string[] };
type Editor = { kind: 'providers'; row?: Provider } | { kind: 'profiles'; row?: Profile };

function ProviderFields({ row, view }: { row?: Provider; view: View }) {
  const saved = !!row && view.saved.includes(row.id);
  const [endpoint, setEndpoint] = useState(row?.endpoint || '');
  const [protocol, setProtocol] = useState(row?.protocol || 'openai');
  const changed = !!row && (row.endpoint !== endpoint.trim() || row.protocol !== protocol);
  return <>
    <Field label={tr('protocol')} hint={view.harnesses.some(h => h.protocols.includes(protocol)) ? undefined : tr('unsupportedProtocol')}>
      <Select name="protocol" value={protocol} disabled={view.readOnly} onChange={e => setProtocol(e.target.value)}>
        <option value="openai">OpenAI</option>
        <option value="anthropic">Anthropic</option>
        <option value="gemini">Gemini</option>
      </Select>
    </Field>
    <Field label={tr('endpoint')} wide hint={tr('endpointHint')}>
      <input type="url" required name="endpoint" placeholder="https://api.example.com/v1" readOnly={view.readOnly}
        value={endpoint} onChange={e => setEndpoint(e.target.value)} />
    </Field>
    <Field label={tr('apiKey')} hint={changed ? tr('replaceKey') : saved ? tr('keepKeySet') : undefined}>
      <input type="password" autoComplete="new-password" name="apiKey" required={!saved || changed} />
    </Field>
    <Field label={tr('fallbackKeys')} hint={tr('fallbackKeysHint')}>
      <input type="password" autoComplete="new-password" name="fallbackKeys" />
    </Field>
  </>;
}

function ProfileFields({ row, view, roles, efforts }: Options & { row?: Profile; view: View }) {
  const [provider, setProvider] = useState(row?.provider || view.config.providers[0]?.id);
  const protocol = view.config.providers.find(p => p.id === provider)?.protocol;
  const compatible = view.harnesses.filter(h => protocol && h.protocols.includes(protocol));
  const missingRoles = row?.roles?.filter(id => !roles.some(r => r.id === id)) || [];
  const missingSpaces = row?.spaces?.filter(id => !view.spaces.some(s => s.id === id)) || [];
  return <>
    <Field label={tr('modelName')} hint={protocol === 'gemini' ? tr('geminiId') : undefined}><input required name="model" defaultValue={row?.model} spellCheck={false} /></Field>
    <Field label={tr('provider')}>
      <Select name="provider" value={provider} onChange={e => setProvider(e.target.value)}>
        {view.config.providers.map(p => <option key={p.id} value={p.id}>{p.id} · {p.protocol}</option>)}
      </Select>
    </Field>
    <Field label={tr('harness')}>
      <Select key={provider} required name="harness" defaultValue={row?.harness}>
        {!compatible.length && <option value="">{tr('noCompatibleHarness')}</option>}
        {compatible.map(h => <option key={h.id} value={h.id}>{harnessLabel(h.label)}</option>)}
      </Select>
    </Field>
    <Field label={tr('effort')}>
      <Select name="effort" defaultValue={row?.effort || ''}>
        <option value="">{tr('inheritEffort')}</option>
        {efforts.map(e => <option key={e} value={e}>{effortLabel(e)}</option>)}
      </Select>
    </Field>
    <Field label={tr('cacheLifetime')} hint={tr('cacheLifetimeHint')}>
      <input type="number" min="0" max="1440" step="any" name="ttl"
        defaultValue={row?.cacheTtlMs == null ? '' : row.cacheTtlMs / 60000} />
    </Field>
    <div className="field field-wide">
      <span className="field-label">{tr('filterTasks')}</span>
      <div className="row wrap">{[...roles, ...missingRoles.map(id => ({ id, label: tr('missingId', { id }) }))].map(r =>
        <label className="checkbox" key={r.id}><input type="checkbox" name="roles" value={r.id} defaultChecked={row?.roles?.includes(r.id)} />{roleLabel(r)}</label>)}</div>
    </div>
    <div className="field field-wide">
      <span className="field-label">{tr('filterSpaces')}</span>
      <div className="row wrap">{[...view.spaces, ...missingSpaces.map(id => ({ id, name: tr('missingId', { id }) }))].map(s =>
        <label className="checkbox" key={s.id}><input type="checkbox" name="spaces" value={s.id}
          defaultChecked={row?.spaces?.includes(s.id)} />{s.name}</label>)}</div>
    </div>
    <Field wide label={tr('priceCurrency')} hint={tr('priceHint')}>
      <input name="currency" pattern="[A-Za-z]{3}" placeholder="USD" defaultValue={row?.currency} />
    </Field>
    {prices.map(key =>
      <Field key={key} label={tr(key)}>
        <input type="number" name={key} min="0" step="any" defaultValue={row?.[key]} />
      </Field>)}
  </>;
}

export function ExecutionProfiles({ roles, efforts }: Options) {
  const [view, setView] = useState<View>();
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState('');
  const errorText = error === 'missingPrimaryKey' ? tr('missingPrimaryKey') : error;
  const [busy, run] = useBusy();
  const update = (body?: object, method = 'PUT') => run(async () => {
    setError('');
    try {
      setView(await request<View>('/execution', body ? method : 'GET', body && { ...body, revision: view?.revision }));
      setEditor(undefined);
    } catch (e) { setError((e as Error).message); }
  });
  useEffect(() => { void update(); }, []);
  if (!view) return <Card title={tr('profiles')}>{error ? <>
    <ErrorNote>{errorText}</ErrorNote><Button small onClick={() => void update()}>{tr('retry')}</Button>
  </> : <Loading />}</Card>;

  const { config, readOnly, saved, disabled } = view;
  const { providers, profiles } = config;
  const number = new Intl.NumberFormat(getLocale(), { maximumSignificantDigits: 15 });
  const open = (next?: Editor) => { setError(''); setEditor(next); };
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editor || busy) return;
    const form = new FormData(e.currentTarget);
    const value = (key: string) => String(form.get(key) || '').trim();
    const id = value('id');
    const enabled = editor.row?.enabled === false ? form.has('enabled') : editor.row?.enabled;
    if (editor.kind === 'providers') {
      const apiKey = value('apiKey');
      const fallbackKeys = value('fallbackKeys').split(',').map(s => s.trim()).filter(Boolean);
      if (!apiKey && fallbackKeys.length) return setError('missingPrimaryKey');
      const next = { id, enabled, endpoint: value('endpoint'), protocol: value('protocol') };
      void update({
        config: readOnly ? undefined : { profiles, providers: editor.row ? providers.map(p => p.id === id ? next : p) : [...providers, next] },
        credentials: apiKey ? [{ id, apiKey, fallbackKeys }] : [],
      });
    } else {
      const selected = (key: string) => form.has(key) ? form.getAll(key).map(String) : undefined;
      const next: Profile = {
        id, enabled, model: value('model'), harness: value('harness'), provider: value('provider'), effort: value('effort') || undefined,
        spaces: selected('spaces'), roles: selected('roles'), currency: value('currency') || undefined,
        cacheTtlMs: value('ttl') ? Math.round(Number(value('ttl')) * 60000) : undefined,
      };
      for (const key of prices) if (value(key)) next[key] = Number(value(key));
      void update({ config: { providers, profiles: editor.row ? profiles.map(p => p.id === id ? next : p) : [...profiles, next] } });
    }
  }

  function move(index: number, direction: number) {
    const next = [...profiles];
    const other = index + direction;
    [next[index], next[other]] = [next[other], next[index]];
    void update({ config: { providers, profiles: next } });
  }
  function controls(item: Editor & { row: Provider | Profile }) {
    const { kind, row } = item;
    const { id } = row;
    const paused = disabled[kind].includes(id);
    const used = kind === 'providers' && profiles.some(p => p.provider === id);
    return <div className="button-row">
      {row.enabled === false ? <Badge>{tr('configDisabled')}</Badge> :
        <Button small variant="secondary" disabled={busy} onClick={() => void update({ kind, id, enabled: paused }, 'PATCH')}>
          {paused ? tr('resume') : tr('pause')}
        </Button>}
      {(!readOnly || kind === 'providers') && <Button small variant="secondary" disabled={busy} onClick={() => open(item)}>
        {readOnly ? tr('rotateKey') : tr('edit')}
      </Button>}
      {kind === 'providers' && saved.includes(id) && <Button small variant="ghost" disabled={busy} onClick={() => {
        if (window.confirm(tr('revokeConfirmation', { id }))) void update({ credentials: [{ id, revoke: true }] });
      }}>{tr('revokeKeys')}</Button>}
      {!readOnly && <Button small variant="ghost" disabled={busy || used} title={used ? tr('removeProfilesFirst') : undefined}
        onClick={() => {
          if (window.confirm(kind === 'providers' ? tr('deleteProvider', { id }) : tr('deleteProfile', { id }))) {
            void update({ config: { ...config, [kind]: config[kind].filter(p => p.id !== id) } });
          }
        }}>{tr('remove')}</Button>}
    </div>;
  }

  return <Card title={tr('profiles')} subtitle={tr('profileSelection')}
    actions={<Button small variant="ghost" disabled={busy} onClick={() => void update()}>{tr('refresh')}</Button>}>
    {readOnly && <Note>{tr('managedProfiles')}</Note>}
    {!editor && error && <ErrorNote>{errorText}</ErrorNote>}
    <div className="harness-cards">
      <div className="harness-card-head">
        <strong>{tr('providerCount', { count: providers.length })}</strong>
        {!readOnly && <Button small variant="secondary" disabled={busy} onClick={() => open({ kind: 'providers' })}>{tr('addProvider')}</Button>}
      </div>
      {providers.map(p => <div className="harness-card" key={p.id}>
        <div className="harness-card-head">
          <div className="harness-title-group">
            <strong>{p.id}</strong><Badge>{p.protocol}</Badge>
            <Badge tone={saved.includes(p.id) ? 'ok' : 'warn'}>{saved.includes(p.id) ? tr('keySaved') : tr('keyRequired')}</Badge>
            {disabled.providers.includes(p.id) && <Badge>{tr('paused')}</Badge>}
          </div>
          {controls({ kind: 'providers', row: p })}
        </div>
        <span className="muted small" style={{ overflowWrap: 'anywhere' }}>{p.endpoint}</span>
      </div>)}
      {providers.length > 0 && <div className="harness-card-head">
        <strong>{tr('profileCount', { count: profiles.length })}</strong>
        {!readOnly && <Button small disabled={busy || !view.harnesses.length} onClick={() => open({ kind: 'profiles' })}>{tr('addProfile')}</Button>}
      </div>}
      {profiles.map((p, i) => {
        const status = view.status[p.id];
        const spaces = p.spaces && joinList(p.spaces.map(id => view.spaces.find(s => s.id === id)?.name || id));
        const taskTypes = p.roles && joinList(p.roles.map(id => roleLabel(roles.find(r => r.id === id) || { id, label: id })));
        const harness = harnessLabel(view.harnesses.find(h => h.id === p.harness)?.label) || p.harness;
        return <div className="harness-card" key={p.id}>
          <div className="harness-card-head">
            <div className="harness-title-group">
              <span className="harness-rank">{i + 1}</span><strong>{p.id}</strong>
              <Badge dot tone={status.ready ? 'ok' : 'warn'}>{status.ready ? tr('available') : modelText(status.reason)}</Badge>
              {status.limitedUntil && <span className="small">{tr('profileResumes', { time: formatTime(status.limitedUntil) })}</span>}
              {!readOnly && profiles.length > 1 && <>
                <button className="mini-btn" disabled={busy || !i} onClick={() => move(i, -1)} title={tr('raiseProfile')} aria-label={tr('raiseNamedProfile', { name: p.id })}><ArrowUp size={13} /></button>
                <button className="mini-btn" disabled={busy || i === profiles.length - 1} onClick={() => move(i, 1)} title={tr('lowerProfile')} aria-label={tr('lowerNamedProfile', { name: p.id })}><ArrowDown size={13} /></button>
              </>}
            </div>
            {controls({ kind: 'profiles', row: p })}
          </div>
          <span className="small" style={{ overflowWrap: 'anywhere' }}>{harness} · {p.provider} · {p.model} · {p.effort ? effortLabel(p.effort) : tr('taskEffort')}</span>
          <span className="muted small">{spaces || tr('allWorkspaces')} · {taskTypes || tr('allTaskTypes')} · {p.cacheTtlMs == null ? tr('defaultCacheLifetime') : tr('cacheMinutes', { minutes: number.format(p.cacheTtlMs / 60000) })}</span>
          <span className="muted small">{tr('rates', {
            currency: p.currency || 'USD', input: number.format(p.inputPrice ?? 0), output: number.format(p.outputPrice ?? 0),
            read: number.format(p.cachePrice ?? 0), write: number.format(p.cacheWritePrice ?? p.inputPrice ?? 0),
          })}</span>
        </div>;
      })}
      {!profiles.length && <span className="muted small">{tr('defaultConnection')} {!view.harnesses.length && tr('noProfileHarness')}</span>}
    </div>
    {editor && <Dialog wide title={editor.kind === 'providers' ? tr(editor.row ? 'editProvider' : 'addProvider') : tr(editor.row ? 'editProfile' : 'newProfile')} onClose={() => !busy && open()}>
      <form className="form" onSubmit={submit}>
        <div className="model-grid">
          <Field label={tr('identifier')} hint={tr('idHint')}>
            <input name="id" required maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" defaultValue={editor.row?.id} readOnly={!!editor.row} />
          </Field>
          {editor.kind === 'providers' ? <ProviderFields row={editor.row} view={view} /> :
            <ProfileFields row={editor.row} view={view} roles={roles} efforts={efforts} />}
          {!readOnly && editor.row?.enabled === false && <Checkbox name="enabled" label={tr('enableInConfig')} />}
        </div>
        {error && <ErrorNote>{errorText}</ErrorNote>}
        <Button type="submit" busy={busy}>{tr('save')}</Button>
      </form>
    </Dialog>}
  </Card>;
}
