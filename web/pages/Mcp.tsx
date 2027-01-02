import { useEffect, useState, type ReactNode } from 'react';
import { Pencil, Play, Plug, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { request } from '../api';
import { AUDIENCE_LABEL, describeImport, willResetCredentials, type ImportOutcome } from '../lib/mcp-editor';
import { tr, harnessLabel, joinList, modelText } from '../lib/model-text';
import { formatCount } from '../format';
import { useApp } from '../context';
import { Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading, Note, Select } from '../components/ui';

type McpTransport = 'stdio' | 'http' | 'sse';
type McpAudience = 'owner' | 'member' | 'guest';

interface McpView {
  name: string;
  label?: string;
  description?: string;
  transport: McpTransport;
  enabled: boolean;
  command?: string;
  args?: string[];
  url?: string;
  audience: McpAudience[];
  sources?: string[];
  spaces: string[];
  envKeys: string[];
  headerKeys: string[];
  source: 'managed' | 'file' | 'extension';
  editable: boolean;
  extension?: string;
  updated?: string;
  proxyDeclared?: boolean;
  shadows?: 'file' | 'extension';
}

interface HarnessMcp {
  id: string;
  label: string;
  where: 'host' | 'container';
  transports: McpTransport[];
}

interface ProbeResult {
  stage?: 'unverified' | 'connect' | 'initialize' | 'tools' | 'initialized' | 'ready';
  ok: boolean;
  transport: string;
  latencyMs?: number;
  status?: number;
  serverInfo?: { name?: string; version?: string };
  toolsCount?: number;
  tools?: { name: string; description: string }[];
  note?: string;
  error?: string;
}

type KvRow = { key: string; value: string; existing?: boolean };

const sourceLabel = (source: McpView['source']) =>
  source === 'file' ? 'mcp.json' : tr(source === 'managed' ? 'managedSource' : 'extensionSource');
const TRANSPORT_LABEL: Record<McpTransport, string> = { http: 'HTTP', sse: 'SSE', stdio: 'stdio' };

const SOURCE_NAMES = {
  get chat() { return tr('sourceChat'); },
  get web() { return tr('sourceWeb'); },
  get dashboard() { return tr('sourceDashboard'); },
  cli: 'CLI',
  get system() { return tr('sourceSystem'); },
};
const sourceOptions = Object.keys(SOURCE_NAMES);
const sourceLabelForTask = (s: string) => SOURCE_NAMES[s as keyof typeof SOURCE_NAMES] ?? s;

function ScopeGroup({label, hint, children}: {label: string; hint: string; children: ReactNode}) {
  return (
    <div className="field" role="group" aria-label={label}>
      <span className="field-label">{label}</span>
      {children}
      <small className="field-hint">{hint}</small>
    </div>
  );
}

function useRequestSources(audience: McpAudience[], initial?: string[]) {
  const [selected, setSelected] = useState(() => initial?.filter(s => sourceOptions.includes(s)) ?? sourceOptions);
  const [input, setInput] = useState(() => initial?.filter(s => s.startsWith('hook:')).map(s => s.slice(5)).join(', ') ?? '');
  const hooks = input.split(/[,，\s]+/).filter(Boolean).map(id => 'hook:' + id);
  const sources = [...selected, ...hooks];
  const error = hooks.length && !audience.includes('member') ? tr('sourceNeedsMember')
    : !sources.length ? tr('sourceRequired') : '';
  const fields = (
    <>
      <ScopeGroup label={tr('sourceFilter')} hint={tr('sourceHint')}>
        <div className="row wrap" style={{ gap: 14 }}>
          {sourceOptions.map(s => (
            <label key={s} className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={selected.includes(s)} onChange={() => setSelected(prev =>
                prev.includes(s) ? prev.filter(value => value !== s) : [...prev, s])} />
              {sourceLabelForTask(s)}
            </label>
          ))}
        </div>
      </ScopeGroup>
      {(audience.includes('member') || input) && (
        <Field label={tr('sourceHooks')} hint={tr('sourceHooksHint')}>
          <input name="hookIds" spellCheck={false} placeholder="desk:lab, desk:west" value={input} onChange={e => setInput(e.target.value)} />
        </Field>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </>
  );
  // Keep the omitted default on legacy entries and let imported JSON narrow ordinary sources.
  const useDefault = !initial && !hooks.length && selected.length === sourceOptions.length;
  return {fields, error, sources: useDefault ? undefined : sources};
}

function KvEditor({
  title,
  hint,
  rows,
  keyPlaceholder,
  onChange,
  onRemoveExisting,
}: {
  title: string;
  hint: string;
  rows: KvRow[];
  keyPlaceholder: string;
  onChange: (next: KvRow[]) => void;
  onRemoveExisting: (key: string) => void;
}) {
  return (
    <div className="form">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <strong className="small">{title}</strong>
        <Button type="button" small variant="secondary" onClick={() => onChange([...rows, { key: '', value: '' }])}>
          <Plus size={13} />{tr('add')}
        </Button>
      </div>
      <p className="muted small" style={{ margin: 0 }}>{hint}</p>
      {rows.map((row, idx) => (
        <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr auto', gap: 8, alignItems: 'center' }}>
          <input
            aria-label={tr('pairName', { title, index: idx + 1 })}
            value={row.key}
            readOnly={row.existing}
            placeholder={keyPlaceholder}
            spellCheck={false}
            onChange={e => onChange(rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))}
          />
          <input
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            aria-label={tr('pairValue', { title, index: idx + 1 })}
            value={row.value}
            placeholder={row.existing ? tr('encryptedSaved') : tr('valueHint')}
            onChange={e => onChange(rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))}
          />
          <Button
            type="button"
            small
            variant="ghost"
            aria-label={tr('removePair', { title, index: idx + 1 })}
            onClick={() => {
              if (row.existing && row.key) onRemoveExisting(row.key);
              onChange(rows.filter((_, i) => i !== idx));
            }}
          >
            <Trash2 size={14} />
          </Button>
        </div>
      ))}
    </div>
  );
}

function ProbeBanner({ result }: { result: ProbeResult }) {
  const unverified = result.stage === 'unverified';
  return (
    <div className="boxed" style={{ marginTop: 10 }}>
      <Note tone={unverified ? 'info' : result.ok ? 'ok' : 'bad'}>
        <strong>{unverified ? tr('unverified') : result.ok ? tr('connected') : tr('connectionFailed')}</strong>
        {result.latencyMs !== undefined && ` · ${result.latencyMs} ms`}
        {result.status !== undefined && ` · HTTP ${result.status}`}
        {result.serverInfo?.name && ` · ${result.serverInfo.name}${result.serverInfo.version ? ' v' + result.serverInfo.version : ''}`}
        {result.toolsCount !== undefined && ` · ${tr('toolsFound', { count: formatCount(result.toolsCount) })}`}
        {result.note && ` · ${modelText(result.note)}`}
        {result.error && ` · ${modelText(result.error)}`}
      </Note>
      {result.tools && result.tools.length > 0 && (
        <div className="badge-row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
          {result.tools.slice(0, 24).map(t => (
            <Badge key={t.name} tone="muted">{t.name}</Badge>
          ))}
          {result.tools.length > 24 && <span className="muted small">{tr('moreTools', { count: formatCount(result.tools.length - 24) })}</span>}
        </div>
      )}
    </div>
  );
}

function McpFormDialog({
  initial,
  existing,
  spaces,
  onClose,
  onSaved,
}: {
  initial: McpView | null;
  existing: McpView[];
  spaces: { id: string; name: string }[];
  onClose: () => void;
  onSaved: (servers: McpView[]) => void;
}) {
  const isEdit = !!initial;
  const [name, setName] = useState(initial?.name || '');
  const [label, setLabel] = useState(initial?.label || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [transport, setTransport] = useState<McpTransport>(initial?.transport || 'http');
  const [url, setUrl] = useState(initial?.url || '');
  const [command, setCommand] = useState(initial?.command || '');
  const [argsText, setArgsText] = useState((initial?.args || []).join('\n'));
  const [headers, setHeaders] = useState<KvRow[]>(
    (initial?.headerKeys || []).map(k => ({ key: k, value: '', existing: true })),
  );
  const [envRows, setEnvRows] = useState<KvRow[]>(
    (initial?.envKeys || []).map(k => ({ key: k, value: '', existing: true })),
  );
  const [removeHeaderKeys, setRemoveHeaderKeys] = useState<string[]>([]);
  const [removeEnvKeys, setRemoveEnvKeys] = useState<string[]>([]);
  const [audience, setAudience] = useState<McpAudience[]>(initial?.audience || ['owner']);
  const scope = useRequestSources(audience, initial?.sources);
  const [selectedSpaces, setSelectedSpaces] = useState<string[]>(initial?.spaces || []);
  const [enabled, setEnabled] = useState(initial ? initial.enabled : true);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ProbeResult | null>(null);

  const collision = !isEdit && existing.find(s => s.name === name.trim().toLowerCase());

  const toggleAud = (a: McpAudience) => {
    setAudience(prev => (prev.includes(a) ? (prev.length > 1 ? prev.filter(x => x !== a) : prev) : [...prev, a]));
  };
  const toggleSpace = (id: string) => {
    setSelectedSpaces(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };
  const pairsFrom = (rows: KvRow[]) =>
    Object.fromEntries(rows.filter(r => r.key.trim() && r.value !== '').map(r => [r.key.trim(), r.value]));

  const buildPayload = () => {
    const isRemote = transport !== 'stdio';
    const args = argsText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return {
      name: name.trim(),
      label: label.trim(),
      description: description.trim(),
      transport,
      enabled,
      ...(isRemote
        ? { url: url.trim(), headers: pairsFrom(headers), removeHeaderKeys }
        : { command: command.trim(), args, env: pairsFrom(envRows), removeEnvKeys }),
      audience,
      sources: scope.sources,
      spaces: selectedSpaces,
    };
  };

  const changedTarget = willResetCredentials(initial, buildPayload());
  const handleTest = async () => {
    setTesting(true);
    setError('');
    setProbe(null);
    try {
      const payload = buildPayload();
      const res = await request<ProbeResult>('/mcp/test', 'POST', payload);
      setProbe(res);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (collision || scope.error) return;
    if (changedTarget && !window.confirm(tr('confirmReset'))) return;
    setBusy(true);
    setError('');
    try {
      const payload = { ...buildPayload(), confirmReset: changedTarget };
      const data = isEdit
        ? await request<{ servers: McpView[] }>(`/mcp/${encodeURIComponent(initial!.name)}`, 'PUT', payload)
        : await request<{ servers: McpView[] }>('/mcp', 'POST', payload);
      onSaved(data.servers);
      onClose();
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={isEdit ? tr('editMcp', { name: initial!.name }) : tr('addMcp')} onClose={onClose}>
      <form className="form" onSubmit={handleSubmit} onChange={() => setProbe(null)}>
        {collision && <Note tone="warn">
          {collision.editable ? tr('idInUse') : tr('idReserved')}
        </Note>}
        <div className="form-grid">
          <Field label={tr('serverId')} hint={tr('serverIdHint')}>
            <input value={name} readOnly={isEdit} required spellCheck={false} placeholder="context7" onChange={e => setName(e.target.value)} />
          </Field>
          <Field label={tr('displayName')}>
            <input value={label} placeholder={tr('exampleName')} onChange={e => setLabel(e.target.value)} />
          </Field>
          <Field label={tr('transport')}>
            <Select value={transport} onChange={e => setTransport(e.target.value as McpTransport)}>
              <option value="http">{tr('streamHttp')}</option>
              <option value="sse">{tr('serverSentEvents')}</option>
              <option value="stdio">{tr('stdioTransport')}</option>
            </Select>
          </Field>
          <Field label={tr('status')}>
            <Select value={enabled ? 'on' : 'off'} onChange={e => setEnabled(e.target.value === 'on')}>
              <option value="on">{tr('enabled')}</option>
              <option value="off">{tr('disabled')}</option>
            </Select>
          </Field>
        </div>

        <Field label={tr('description')}>
          <input value={description} placeholder={tr('exampleDescription')} onChange={e => setDescription(e.target.value)} />
        </Field>

        {transport !== 'stdio' ? (
          <>
            <Field label={tr('serverUrl')} hint={tr('serverUrlHint')}>
              <input value={url} required spellCheck={false} placeholder="https://mcp.example.com/mcp" onChange={e => setUrl(e.target.value)} />
            </Field>
            <KvEditor
              title={tr('headers')}
              hint={tr('valueStorage')}
              rows={headers}
              keyPlaceholder="Authorization"
              onChange={setHeaders}
              onRemoveExisting={k => setRemoveHeaderKeys(prev => [...prev, k])}
            />
          </>
        ) : (
          <>
            <Field label={tr('command')} hint={tr('commandHint')}>
              <input value={command} required spellCheck={false} placeholder="npx" onChange={e => setCommand(e.target.value)} />
            </Field>
            <Field label={tr('arguments')}>
              <textarea rows={3} spellCheck={false} value={argsText} placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/workspace'} onChange={e => setArgsText(e.target.value)} />
            </Field>
            <KvEditor
              title={tr('environment')}
              hint={tr('valueStorage')}
              rows={envRows}
              keyPlaceholder="API_KEY"
              onChange={setEnvRows}
              onRemoveExisting={k => setRemoveEnvKeys(prev => [...prev, k])}
            />
          </>
        )}

        {changedTarget && (
          <Note tone="warn">{tr('changedTarget')}</Note>
        )}
        <ScopeGroup label={tr('audience')} hint={tr('audienceHint')}>
          <div className="row wrap" style={{ gap: 14 }}>
            {(['owner', 'member', 'guest'] as McpAudience[]).map(a => (
              <label key={a} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={audience.includes(a)} onChange={() => toggleAud(a)} />
                <span>{AUDIENCE_LABEL[a]}</span>
              </label>
            ))}
          </div>
        </ScopeGroup>

        {scope.fields}
        <ScopeGroup label={tr('restrictSpaces')} hint={tr('restrictSpacesHint')}>
          <div className="row wrap" style={{ gap: 14 }}>
            {spaces.map(s => (
              <label key={s.id} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={selectedSpaces.includes(s.id)} onChange={() => toggleSpace(s.id)} />
                <span>{s.name}</span>
              </label>
            ))}
          </div>
        </ScopeGroup>

        {error && <ErrorNote>{error}</ErrorNote>}
        {probe && <ProbeBanner result={probe} />}

        <div className="button-row">
          <Button type="submit" disabled={!!collision || !!scope.error || testing} busy={busy}>{tr('save')}</Button>
          <Button type="button" variant="secondary" disabled={!!collision || !!scope.error || busy} busy={testing} onClick={() => void handleTest()}>
            <Play size={14} />{transport === 'stdio' ? tr('checkConfig') : tr('testHandshake')}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>{tr('cancel')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

function McpImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (servers: McpView[], results: ImportOutcome) => void;
}) {
  const [text, setText] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [audience, setAudience] = useState<McpAudience[]>(['owner']);
  const scope = useRequestSources(audience);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | ImportOutcome>('');

  const toggleAud = (a: McpAudience) => {
    setAudience(prev => (prev.includes(a) ? (prev.length > 1 ? prev.filter(x => x !== a) : prev) : [...prev, a]));
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (scope.error) return;
    setBusy(true);
    setError('');
    try {
      const data = await request<ImportOutcome & { servers: McpView[] }>('/mcp/import', 'POST', {
        json: text, audience, sources: scope.sources, overwrite,
      });
      const results = describeImport(data);
      if (!results.length) {
        setError('nothingToImport');
        return;
      }
      if (results.every(item => item.skipped)) {
        setError(data);
        return;
      }
      onImported(data.servers, data);
      onClose();
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={tr('importDialog')} onClose={onClose}>
      <form className="form" onSubmit={handleImport}>
        <Field label="mcpServers JSON" hint={tr('importFormats')}>
          <textarea
            rows={10}
            required
            spellCheck={false}
            value={text}
            placeholder={'{\n  "mcpServers": {\n    "context7": {\n      "url": "https://mcp.context7.com/mcp",\n      "headers": { "Authorization": "Bearer ${secret:context7}" }\n    }\n  }\n}'}
            onChange={e => { setText(e.target.value); setOverwrite(false); setError(''); }}
          />
        </Field>
        <ScopeGroup label={tr('newServerAudience')} hint={tr('importAudienceHint')}>
          <div className="row wrap" style={{ gap: 14 }}>
            {(['owner', 'member', 'guest'] as McpAudience[]).map(a => (
              <label key={a} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={audience.includes(a)} onChange={() => toggleAud(a)} />
                <span>{AUDIENCE_LABEL[a]}</span>
              </label>
            ))}
          </div>
        </ScopeGroup>
        {scope.fields}
        <label className="row">
          <input type="checkbox" checked={overwrite} onChange={e => { setOverwrite(e.target.checked); setError(''); }} />
          {tr('allowOverwrite')}
        </label>
        <p className="small muted">{tr('overwriteHint')}</p>
        {error && <ErrorNote>{typeof error === 'string'
          ? error === 'nothingToImport' ? tr('nothingToImport') : error
          : describeImport(error).map((item, i) => <div key={i}>{item.name} · {item.status}</div>)}</ErrorNote>}
        <div className="button-row">
          <Button type="submit" disabled={!!scope.error} busy={busy}><Upload size={14} />{overwrite ? tr('importOverwrite') : tr('importNew')}</Button>
          <Button type="button" variant="ghost" onClick={onClose}>{tr('cancel')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

type Notice = { key: 'serverEnabled' | 'serverDisabled' | 'serverDeleted'; name: string }
  | { key: 'serverUpdated' | 'serverAdded' };

export function Mcp() {
  const { spaces, spaceName, refresh } = useApp();
  const [servers, setServers] = useState<McpView[] | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessMcp[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<Notice>();
  const [importOutcome, setImportOutcome] = useState<ImportOutcome>();
  const importResults = importOutcome ? describeImport(importOutcome) : [];
  const [editing, setEditing] = useState<McpView | null | undefined>(undefined);
  const [importing, setImporting] = useState(false);
  const [testingName, setTestingName] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({});

  const load = async () => {
    setError('');
    try {
      const data = await request<{ servers: McpView[]; harnesses: HarnessMcp[] }>('/mcp');
      setServers(data.servers);
      setHarnesses(data.harnesses);
      setProbes({});
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  useEffect(() => { void load(); }, []);

  const syncSaved = (next: McpView[], msg?: Notice) => {
    setServers(next);
    setProbes({});
    setNotice(msg);
    setImportOutcome(undefined);
    void refresh();
  };

  const handleTest = async (name: string) => {
    setTestingName(name);
    setError('');
    try {
      const res = await request<ProbeResult>(`/mcp/${encodeURIComponent(name)}/test`, 'POST', {});
      setProbes(prev => ({ ...prev, [name]: res }));
    } catch (e: any) {
      setProbes(prev => ({ ...prev, [name]: { ok: false, transport: 'http', error: String(e?.message || e) } }));
    } finally {
      setTestingName(null);
    }
  };

  const handleToggle = async (s: McpView) => {
    setError('');
    try {
      const data = await request<{ servers: McpView[] }>(`/mcp/${encodeURIComponent(s.name)}/toggle`, 'PATCH', { enabled: !s.enabled });
      syncSaved(data.servers, { key: s.enabled ? 'serverDisabled' : 'serverEnabled', name: s.name });
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  const handleDelete = async (s: McpView) => {
    if (!window.confirm(tr('deleteServer', { name: s.label || s.name }))) return;
    setError('');
    try {
      const data = await request<{ servers: McpView[] }>(`/mcp/${encodeURIComponent(s.name)}`, 'DELETE');
      syncSaved(data.servers, { key: 'serverDeleted', name: s.name });
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  if (error && !servers) return <Card title={tr('mcpServers')}><ErrorNote>{error}</ErrorNote></Card>;
  if (!servers) return <Card title={tr('mcpServers')}><Loading /></Card>;

  return (
    <>
      <div className="row wrap" style={{ gap: 8, marginBottom: 12, justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <Button onClick={() => setEditing(null)}><Plus size={14} />{tr('addMcp')}</Button>
          <Button variant="secondary" onClick={() => setImporting(true)}><Upload size={14} />{tr('pasteJson')}</Button>
        </div>
        <Button variant="ghost" small onClick={() => void load()}><RefreshCw size={14} />{tr('refresh')}</Button>
      </div>

      {importResults.length > 0 && (
        <div className="boxed" style={{ marginBottom: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>{tr('importResults')}</strong>
            <Button small variant="ghost" onClick={() => setImportOutcome(undefined)}>{tr('collapse')}</Button>
          </div>
          {importResults.map((item, i) => (
            <div key={i} className="row wrap">
              <Badge tone={item.skipped ? 'warn' : 'ok'}>{item.name}</Badge>
              <span>{item.status}</span>
            </div>
          ))}
        </div>
      )}
      {notice && <div style={{ marginBottom: 12 }}><Note tone="ok">{tr(notice.key, notice)}</Note></div>}
      {error && <div style={{ marginBottom: 12 }}><ErrorNote>{error}</ErrorNote></div>}

      {harnesses.length > 0 && (
        <details style={{ marginBottom: 12 }}>
          <summary>{tr('requirements')}</summary>
          {harnesses.map(h => (
            <div key={h.id} className="row wrap small" style={{ marginTop: 8 }}>
              <strong>{harnessLabel(h.label)}</strong>
              {h.transports.map(t => <Badge key={t}>{TRANSPORT_LABEL[t]}</Badge>)}
              <span className="muted">{h.where === 'host' ? tr('hostConnection') : tr('containerEgress')}</span>
              {h.id === 'pi' && <span>{tr('cliBridge')}</span>}
              {(h.id === 'acp' || h.id === 'opencode') && <span>{tr('acpSupport')}</span>}
              {!h.transports.length && <span>{tr('noTransports')}</span>}
            </div>
          ))}
          <p className="small muted">{tr('networkHint')}</p>
        </details>
      )}

      {!servers.length ? (
        <Card title={tr('mcpServers')}>
          <Empty title={tr('noServers')}>
            {tr('addServerHint')}
          </Empty>
        </Card>
      ) : (
        <div className="form">
          {servers.map(s => (
            <Card
              key={s.name}
              title={s.label ? `${s.label} (${s.name})` : s.name}
              subtitle={s.description || (s.url ? s.url : `${s.command || ''} ${(s.args || []).join(' ')}`.trim())}
              actions={(
                <div className="row wrap" style={{ gap: 6 }}>
                  <Badge tone="info">{TRANSPORT_LABEL[s.transport]}</Badge>
                  <Badge tone="muted">{sourceLabel(s.source)}{s.extension ? ` · ${s.extension}` : ''}</Badge>
                  <Badge tone={s.enabled ? 'ok' : 'muted'} dot>{s.enabled ? tr('enabled') : tr('disabled')}</Badge>
                </div>
              )}
            >
              <div className="badge-row" style={{ flexWrap: 'wrap', marginBottom: 10 }}>
                <Plug size={13} className="muted" />
                <span className="muted small">{tr('serverAudience', { audience: s.audience.map(a => AUDIENCE_LABEL[a]).join(' / ') })}</span>
                <span className="muted small">· {tr('serverSources', { sources: s.sources
                  ? joinList(s.sources.map(sourceLabelForTask)) || tr('sourceInvalid') : tr('sourceDefault') })}</span>
                <span className="muted small">· {tr('serverSpaces', { spaces: s.spaces.length ? joinList(s.spaces.map(spaceName)) : tr('all') })}</span>
                {s.headerKeys.length > 0 && <Badge tone="muted">{tr('serverHeaders', { keys: joinList(s.headerKeys) })}</Badge>}
                {s.envKeys.length > 0 && <Badge tone="muted">{tr('serverEnv', { keys: joinList(s.envKeys) })}</Badge>}
              </div>

              {s.shadows && (
                <Note tone="warn">{tr('shadowedServer', { source: sourceLabel(s.shadows) })}</Note>
              )}
              {s.enabled && harnesses.length > 0 && (
                <p className="small muted">
                  {tr('supportedHarnesses', { names: joinList(harnesses.filter(h => h.transports.includes(s.transport))
                    .map(h => h.id === 'pi' ? tr('viaCli', { name: h.label }) : harnessLabel(h.label))) || tr('none') })}
                </p>
              )}
              {s.enabled && s.url && !s.proxyDeclared && (
                <Note tone="warn">{tr('missingEgress')}</Note>
              )}
              <div className="button-row">
                <Button small variant="secondary" busy={testingName === s.name} onClick={() => void handleTest(s.name)}>
                  <Play size={13} />{s.transport === 'stdio' ? tr('checkConfig') : tr('testHandshake')}
                </Button>
                {s.editable && (
                  <>
                    <Button small variant="secondary" onClick={() => void handleToggle(s)}>
                      {s.enabled ? tr('disable') : tr('enable')}
                    </Button>
                    <Button small variant="secondary" onClick={() => setEditing(s)}>
                      <Pencil size={13} />{tr('edit')}
                    </Button>
                    <Button small variant="ghost" onClick={() => void handleDelete(s)}>
                      <Trash2 size={13} />{tr('remove')}
                    </Button>
                  </>
                )}
              </div>

              {probes[s.name] && <ProbeBanner result={probes[s.name]} />}
            </Card>
          ))}
        </div>
      )}

      {editing !== undefined && (
        <McpFormDialog
          initial={editing}
          existing={servers}
          spaces={spaces.filter(s => s.kind !== 'shared')}
          onClose={() => setEditing(undefined)}
          onSaved={next => syncSaved(next, { key: editing ? 'serverUpdated' : 'serverAdded' })}
        />
      )}
      {importing && (
        <McpImportDialog
          onClose={() => setImporting(false)}
          onImported={(next, results) => { syncSaved(next); setImportOutcome(results); }}
        />
      )}
    </>
  );
}
