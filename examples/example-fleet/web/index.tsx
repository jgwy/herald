import {useState} from 'react';
import {createTranslator, useLocale, Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading, Note, Stat, defineWebExtension,
 formatTime, request, useAsync, useBusy} from '@herald/sdk/web';
import messages from './messages';

const tr = createTranslator(messages);

type Status = 'unconfirmed' | 'pending' | 'accepted' | 'declined';
type Proposal = {id: string; title: string; status: Status; expires: number};
type Peer = {
 peer: string; origin: string; allowed: boolean; mode: string | null; checked: number | null;
 online: boolean; incoming: Proposal[]; outgoing: Proposal[];
};
type View = {key: string; mode: string; origins: string[]; peers: Peer[]};
const endpoint = '/example-fleet';
const time = (ms: number) => formatTime(new Date(ms).toISOString());
const modeName = (mode: string) => mode === 'team' ? tr('team') : tr('personal');

function Fleet() {
 useLocale();
 const {data, error, reload} = useAsync(() => request<View>(endpoint), []);
 const [busy, run] = useBusy();
 const [failure, setFailure] = useState<string | null>('');
 const [draft, setDraft] = useState<{peer: Peer; id: string; title: string} | null>(null);
 const [reviewed, setReviewed] = useState(false);
 const [key, setKey] = useState('');
 const act = (action: object) => run(async () => {
  setFailure('');
  try { await request(endpoint, 'POST', action); }
  catch (e) { setFailure(e instanceof Error ? e.message : null); }
  finally { reload(); }
 });
 if (error) return <ErrorNote>{error}</ErrorNote>;
 if (!data) return <Loading/>;
 const peers = data.peers;
 const active = peers.filter(p => p.allowed);
 const available = data.origins.filter(o => !peers.some(p => p.origin === o));
 const start = (peer: Peer, item?: Proposal) => {
  setDraft({peer, id: item?.id ?? crypto.randomUUID(), title: item?.title ?? ''});
  setReviewed(false);
 };
 function row(p: Peer, item: Proposal, incoming: boolean) {
  const decide = (status: string) => act({op: 'decide', peer: p.peer, id: item.id, status});
  return <div className="row wrap" key={item.id}>
   <div className="row-main">
    <strong style={{overflowWrap: 'anywhere'}}>{item.title}</strong>
    <div className="small muted">{incoming ? tr('incoming') : tr('outgoing')} · {tr('expires', {time: time(item.expires)})}</div>
   </div>
   <Badge tone={item.status === 'accepted' ? 'ok' : item.status === 'declined' ? 'muted' : 'warn'}>{tr(item.status)}</Badge>
   {p.allowed && incoming && item.status === 'pending' && <>
    <Button small disabled={busy} onClick={() => decide('accepted')}>{tr('accept')}</Button>
    <Button small variant="secondary" disabled={busy} onClick={() => decide('declined')}>{tr('decline')}</Button>
   </>}
   {p.allowed && !incoming && item.status === 'unconfirmed' &&
    <Button small variant="secondary" disabled={busy} onClick={() => start(p, item)}>{tr('retry')}</Button>}
  </div>;
 }
 return <>
  <div className="stats">
   <Stat label={tr('authorized')} value={active.length}/>
   <Stat label={tr('online')} value={active.filter(p => p.online).length}/>
   <Stat label={tr('inbox')} value={active.flatMap(p => p.incoming).filter(i => i.status === 'pending').length}/>
  </div>
  <Card title={tr('fleet')} subtitle={tr('about')}
   actions={<div className="button-row">
    <Button variant="secondary" disabled={busy} onClick={reload}>{tr('refresh')}</Button>
    <Button busy={busy} disabled={!active.length} onClick={() => act({op: 'sync'})}>{tr('sync')}</Button>
   </div>}>
   {failure !== '' && <ErrorNote>{failure ?? tr('failed')}</ErrorNote>}
   {!peers.length && <Empty title={tr('empty')}>{tr('connect')}</Empty>}
   {peers.map(p => <section className="form" key={p.peer} style={{marginBlock: 18}}>
    <div className="row wrap">
     <strong style={{overflowWrap: 'anywhere'}}>{p.origin}</strong>
     {p.mode && <Badge>{modeName(p.mode)}</Badge>}
     <Badge dot tone={!p.allowed ? 'muted' : p.online ? 'ok' : 'warn'}>
      {!p.allowed ? tr('disabled') : !p.checked ? tr('unchecked') : tr(p.online ? 'reachable' : 'unreachable') + ' · ' + time(p.checked)}
     </Badge>
     <Button small disabled={!p.allowed || busy} onClick={() => start(p)}>{tr('propose')}</Button>
     <Button small variant="ghost" disabled={busy} onClick={() => {
      if (window.confirm(tr('revokePrompt', {origin: p.origin}))) {
       void act({op: 'revoke', peer: p.peer});
      }
     }}>{tr('revoke')}</Button>
    </div>
    <code className="small muted" style={{overflowWrap: 'anywhere'}}>{p.peer}</code>
    <div className="rows">{p.incoming.map(i => row(p, i, true))}</div>
    <div className="rows">{p.outgoing.map(i => row(p, i, false))}</div>
   </section>)}
  </Card>
  <Card title={tr('localKey', {mode: modeName(data.mode)})} subtitle={tr('keyHint')}>
   <p><code style={{overflowWrap: 'anywhere'}}>{data.key}</code></p>
   {!data.origins.length && <Note>{tr('configure')}</Note>}
   {!!available.length && <form className="form" onSubmit={e => {
    e.preventDefault();
    const origin = new FormData(e.currentTarget).get('origin');
    void act({op: 'grant', origin, peer: key.trim()});
    setKey('');
   }}>
    <div className="form-grid">
     <Field label={tr('peerAddress')}><select name="origin">{available.map(o => <option key={o}>{o}</option>)}</select></Field>
     <Field label={tr('peerKey')}><input required value={key} onChange={e => setKey(e.target.value)} autoComplete="off" spellCheck={false}/></Field>
    </div>
    <div><Button type="submit" disabled={busy || key.trim().length !== 43}>{tr('grant')}</Button></div>
   </form>}
  </Card>
  {draft && <Dialog title={tr('share')} onClose={() => setDraft(null)} hasDraft={() => !!draft.title}>
   <form className="form" onSubmit={e => {
    e.preventDefault();
    void act({op: 'send', peer: draft.peer.peer, id: draft.id, title: draft.title.trim(), reviewed});
    setDraft(null);
   }}>
    <Field label={tr('recipient')}><strong>{draft.peer.origin}</strong></Field>
    <Field label={tr('title')} hint={tr('titleHint')}>
     <input required maxLength={100} value={draft.title} readOnly={draft.peer.outgoing.some(i => i.id === draft.id)}
      onChange={e => { setDraft({...draft, title: e.target.value}); setReviewed(false); }}/>
    </Field>
    <label className="checkbox"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)}/>{tr('reviewed')}</label>
    <div><Button type="submit" disabled={!reviewed || !draft.title.trim() || busy}>{tr('send')}</Button></div>
   </form>
  </Dialog>}
 </>;
}

export default defineWebExtension({pages: [{id: 'fleet', get label() { return tr('fleet'); }, component: Fleet, order: 55}]});
