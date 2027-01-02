import { useMemo, useState } from 'react';
import { History, Pencil, Plus, Search } from 'lucide-react';
import { api } from '../api';
import { useApp, canWrite } from '../context';
import { formatTime, relativeTime } from '../format';
import { useAsync } from '../hooks';
import type { DocumentFull, DocumentRow } from '../types';
import { Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading, useBusy, Select } from '../components/ui';
import { PageHeader } from './PageHeader';
import { brand } from '../brand';
import { createTranslator } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

/** Knowledge library: list from state (or a list endpoint), bodies fetched on open. */
export default function Knowledge({ initialSpace }: { initialSpace?: string }) {
  const { state, spaces, spaceName } = useApp();
  const fallback = useAsync(
    () => Promise.resolve(state.documents || []),
    [state.documents ? 'state' : 'remote'],
  );
  const documents: DocumentRow[] = state.documents ?? fallback.data ?? [];
  const [space, setSpace] = useState(initialSpace || '');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const d of documents) c[d.space_id] = (c[d.space_id] || 0) + 1;
    return c;
  }, [documents]);

  const q = query.trim().toLowerCase();
  const shown = documents.filter(d =>
    (!space || d.space_id === space)
    && (!q || [d.title, d.path, d.summary, d.source].some(x => x?.toLowerCase().includes(q))));

  return (
    <>
      <PageHeader
        title={tr('knowledge')}
        subtitle={tr('knowledgeHint', { name: brand.agent })}
        actions={spaces.some(s => canWrite(state, s.id)) && <Button onClick={() => setCreating(true)}><Plus size={15} />{tr('newDocument')}</Button>}
      />
      <Card>
        <div className="toolbar">
          <div className="chips">
            <button type="button" className={space === '' ? 'chip active' : 'chip'} onClick={() => setSpace('')}>
              {tr('all')} <span>{documents.length}</span>
            </button>
            {spaces.map(s => (
              <button type="button" key={s.id} className={space === s.id ? 'chip active' : 'chip'} onClick={() => setSpace(s.id)}>
                {s.name} <span>{counts[s.id] || 0}</span>
              </button>
            ))}
          </div>
          <label className="search">
            <Search size={15} />
            <input value={query} onChange={e => setQuery(e.target.value)} aria-label={tr('documentSearch')} placeholder={tr('documentSearch')} />
          </label>
        </div>
        {fallback.error && !state.documents && <ErrorNote>{fallback.error}</ErrorNote>}
        {!state.documents && fallback.loading && <Loading />}
        {shown.length ? (
          <div className="rows">
            {shown.map(d => (
              <button type="button" className="row doc-row" key={d.id} onClick={() => setOpen(d.id)}>
                <div className="row-main">
                  <strong className="row-title">{d.title}</strong>
                  {d.summary && <span className="muted clamp-2">{d.summary}</span>}
                  <small className="muted">
                    {!space && <>{spaceName(d.space_id)} · </>}
                    {d.path || d.source || tr('manualSource')} · v{d.version} · {relativeTime(d.updated)}
                  </small>
                </div>
              </button>
            ))}
          </div>
        ) : (
          documents.length > 0 || !fallback.loading ? (
            <Empty title={documents.length ? tr('noDocumentsFound') : tr('emptyKnowledge')}>
              {documents.length ? tr('tryDocumentSearch') : tr('knowledgeIntro')}
            </Empty>
          ) : null
        )}
      </Card>
      {open && <DocumentDialog id={open} onClose={() => setOpen(null)} />}
      {creating && <DocumentEditor initialSpace={space || 'private'} onClose={() => setCreating(false)} />}
    </>
  );
}

function DocumentDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { state, spaceName } = useApp();
  const { data: doc, error, reload } = useAsync(() => api.document(id), [id]);
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  if (editing && doc) {
    return <DocumentEditor doc={doc} onClose={() => { setEditing(false); reload(); }} />;
  }
  return (
    <Dialog title={doc?.title || tr('document')} onClose={onClose} wide>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!doc ? <Loading /> : (
        <>
          <div className="doc-meta">
            <Badge>{spaceName(doc.space_id)}</Badge>
            <span className="muted small">v{doc.version} · {formatTime(doc.updated)} · {doc.path || doc.source}</span>
            <div className="button-row">
              <Button small variant="secondary" onClick={() => setShowHistory(!showHistory)}><History size={14} />{tr('history')}</Button>
              {canWrite(state, doc.space_id) && <Button small onClick={() => setEditing(true)}><Pencil size={14} />{tr('edit')}</Button>}
            </div>
          </div>
          {showHistory && <DocumentHistory doc={doc} onRestored={reload} />}
          <article className="doc-body">{doc.body}</article>
        </>
      )}
    </Dialog>
  );
}

function DocumentHistory({ doc, onRestored }: { doc: DocumentFull; onRestored: () => void }) {
  const { state, run } = useApp();
  const { data, error } = useAsync(() => api.documentHistory(doc.id), [doc.id, doc.version]);
  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Loading />;
  return (
    <div className="history">
      {data.map(v => (
        <details key={v.version}>
          <summary>
            <span>v{v.version} · {formatTime(v.created)}</span>
            {v.version !== doc.version && canWrite(state, doc.space_id) && (
              <button
                type="button"
                className="link"
                onClick={async e => {
                  e.preventDefault();
                  if (await run(() => api.rollbackDocument(doc.id, v.version), tr('restored'))) onRestored();
                }}
              >
                {tr('restore')}
              </button>
            )}
          </summary>
          <pre className="result">{v.body}</pre>
        </details>
      ))}
    </div>
  );
}

function DocumentEditor({ doc, initialSpace, onClose }: { doc?: DocumentFull; initialSpace?: string; onClose: () => void }) {
  const { state, spaces, run } = useApp();
  const [busy, wrap] = useBusy();
  return (
    <Dialog title={doc ? tr('editDocument') : tr('newDocument')} onClose={onClose} wide>
      <form
        className="form"
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body = {
            spaceId: String(f.get('spaceId') || doc?.space_id),
            title: String(f.get('title')),
            body: String(f.get('body')),
            source: String(f.get('source') || tr('manualSource')),
          };
          void wrap(async () => {
            if (await run(() => api.saveDocument(body, doc?.id), tr('saved'))) onClose();
          });
        }}
      >
        {!doc && (
          <Field label={tr('space')}>
            <Select name="spaceId" defaultValue={initialSpace}>
              {spaces.filter(s => canWrite(state, s.id)).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label={tr('title')}><input name="title" required maxLength={150} defaultValue={doc?.title} /></Field>
        <Field label={tr('body')}><textarea name="body" rows={16} required defaultValue={doc?.body} className="mono" /></Field>
        <Field label={tr('source')}><input name="source" maxLength={2000} defaultValue={doc?.source || tr('manualSource')} /></Field>
        <div className="button-row end">
          <Button variant="ghost" onClick={onClose}>{tr('cancel')}</Button>
          <Button type="submit" busy={busy}>{tr('saveVersion')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
