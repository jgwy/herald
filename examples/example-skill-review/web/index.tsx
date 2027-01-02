import { useEffect, useState } from 'react';
import {createTranslator, useLocale, request, Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading,
 Note, formatTime, PageHeader, defineWebExtension} from '@herald/sdk/web';
import messages from './messages';

const tr = createTranslator(messages);

const states = {
  pending: 'warn',
  published: 'ok',
  rejected: 'bad',
  withdrawn: 'muted',
} as const;

type Skill = { id: string; revision: string; description: string };
type Target = { id: string; name: string; reviewers: { id: string; name: string }[] };
type Proposal = {
  id: string; skillId: string; spaceName: string; authorName: string; reviewerName: string;
  reviewerId: string; status: keyof typeof states; created: string; decided: string | null; note: string;
};
type Overview = { userId: string; skills: Skill[]; targets: Target[]; proposals: Proposal[] };
type Panel =
  | { kind: 'edit'; skill?: Skill & { content: string } }
  | { kind: 'submit'; skill: Skill & { content: string } }
  | { kind: 'review'; proposal: Proposal & { content: string } };

const base = '/team-skills';
const personal = (id: string) => base + '/personal/' + encodeURIComponent(id);
const proposal = (id: string) => base + '/proposals/' + encodeURIComponent(id);

export function TeamSkills() {
  useLocale();
  const [data, setData] = useState<Overview>();
  const [panel, setPanel] = useState<Panel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>('');
  const failure = error ?? tr('failed');
  const [space, setSpace] = useState('');
  const [note, setNote] = useState('');
  const target = data?.targets.find(s => s.id === space);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : null);
    } finally {
      setBusy(false);
    }
  }

  async function load() {
    setData(await request<Overview>(base));
  }
  useEffect(() => { void run(load); }, []);

  function change(path: string, method: string, body: unknown) {
    void run(async () => {
      await request(path, method, body);
      setPanel(undefined);
      await load();
    });
  }

  function openSkill(id: string, kind: 'edit' | 'submit') {
    void run(async () => {
      const skill = await request<Skill & { content: string }>(personal(id));
      setSpace(data?.targets.find(s => s.reviewers.length)?.id || '');
      setPanel({ kind, skill });
    });
  }

  function openProposal(id: string) {
    void run(async () => {
      const snapshot = await request<Proposal & { content: string }>(proposal(id));
      setNote('');
      setPanel({ kind: 'review', proposal: snapshot });
    });
  }

  const p = panel?.kind === 'review' ? panel.proposal : undefined;
  const reviewing = p?.reviewerId === data?.userId;
  const inbox = data?.proposals.filter(item => item.status === 'pending' && item.reviewerId === data.userId).length;
  const close = () => { if (!busy) { setPanel(undefined); setError(''); } };

  return (
    <>
      <PageHeader title={tr('title')} subtitle={tr('subtitle')}
        actions={<>
          <Button small variant="secondary" disabled={busy} onClick={() => void run(load)}>{tr('refresh')}</Button>
          <Button small disabled={busy || !data} onClick={() => { setError(''); setPanel({ kind: 'edit' }); }}>{tr('create')}</Button>
        </>} />
      {!panel && failure && <ErrorNote>{failure}</ErrorNote>}
      {!data && busy && <Loading />}
      {data && <>
        <Card title={tr('mine')} subtitle={tr('editHint')}>
          {!data.skills.length ? <Empty title={tr('emptySkills')}>{tr('createHint')}</Empty> :
            <div className="skill-grid">
              {data.skills.map(s => (
                <Card key={s.id}>
                  <div className="form">
                    <strong style={{ overflowWrap: 'anywhere' }}>{s.id}</strong>
                    <p className="muted small clamp-4">{s.description}</p>
                    <div className="button-row">
                      <Button small variant="secondary" disabled={busy} onClick={() => openSkill(s.id, 'edit')}>{tr('edit')}</Button>
                      <Button small disabled={busy} onClick={() => openSkill(s.id, 'submit')}>{tr('submit')}</Button>
                    </div>
                  </div>
                </Card>
              ))}
            </div>}
        </Card>
        <Card title={tr('proposals')} actions={inbox ? <Badge tone="warn">{tr('inbox', {count: inbox})}</Badge> : null}>
          {!data.proposals.length ? <Empty title={tr('emptyProposals')}>{tr('proposalHint')}</Empty> :
            <div className="table-wrap">
              <table>
                <thead><tr><th>{tr('skillSpace')}</th><th>{tr('author')}</th><th>{tr('reviewer')}</th><th>{tr('created')}</th><th>{tr('status')}</th><th /></tr></thead>
                <tbody>{data.proposals.map(item => {
                  const review = item.reviewerId === data.userId && item.status === 'pending';
                  return <tr key={item.id}>
                    <td><strong>{item.skillId}</strong><div className="muted small">{item.spaceName}</div></td>
                    <td>{item.authorName}</td><td>{item.reviewerName}</td><td>{formatTime(item.created)}</td>
                    <td><Badge tone={states[item.status]}>{tr(item.status)}</Badge></td>
                    <td><Button small variant={review ? 'primary' : 'secondary'} disabled={busy}
                      onClick={() => openProposal(item.id)}>{review ? tr('review') : tr('view')}</Button></td>
                  </tr>;
                })}</tbody>
              </table>
            </div>}
        </Card>
      </>}
      {panel?.kind === 'edit' && <Dialog title={panel.skill ? tr('editSkill') : tr('createSkill')} wide onClose={close}>
        <form className="form" onSubmit={e => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const id = panel.skill?.id ?? String(form.get('id'));
          const body = String(form.get('content'));
          const content = panel.skill ? body : `---\nname: ${id}\ndescription: ${String(form.get('description')).trim()}\n---\n\n${body}`;
          change(personal(id), 'PUT', { content, revision: panel.skill?.revision ?? null });
        }}>
          {!panel.skill && <>
            <Field label={tr('identifier')} hint={tr('identifierHint')}>
              <input name="id" required pattern="[a-z0-9][a-z0-9\-]{0,63}" maxLength={64} placeholder="weekly-report" autoFocus />
            </Field>
            <Field label={tr('purpose')}><input name="description" required maxLength={550} placeholder={tr('example')} /></Field>
          </>}
          <Field label={panel.skill ? 'SKILL.md' : tr('instructions')}
            hint={panel.skill ? tr('editFile') : tr('newFile')}>
            <textarea rows={14} name="content" required defaultValue={panel.skill?.content} spellCheck={false} />
          </Field>
          {failure && <ErrorNote>{failure}</ErrorNote>}
          <div className="button-row end">
            {panel.skill && <Button variant="danger" disabled={busy} onClick={() => {
              if (panel.skill && confirm(tr('deletePrompt'))) {
                change(personal(panel.skill.id), 'DELETE', { revision: panel.skill.revision });
              }
            }}>{tr('remove')}</Button>}
            <Button type="submit" busy={busy}>{tr('save')}</Button>
          </div>
        </form>
      </Dialog>}
      {panel?.kind === 'submit' && <Dialog title={tr('submitTitle', {id: panel.skill.id})} wide onClose={close}>
        <form className="form" onSubmit={e => {
          e.preventDefault();
          const reviewerId = new FormData(e.currentTarget).get('reviewer');
          change(base + '/proposals', 'POST', { skillId: panel.skill.id, revision: panel.skill.revision, spaceId: space, reviewerId });
        }}>
          <Note>{tr('privacy')}</Note>
          {target ? <div className="form-grid">
            <Field label={tr('destination')}><select value={space} onChange={e => setSpace(e.target.value)}>
              {data?.targets.map(s => <option key={s.id} value={s.id} disabled={!s.reviewers.length}>{s.name}</option>)}
            </select></Field>
            <Field label={tr('assign')}><select key={space} name="reviewer" required defaultValue="">
              <option disabled value="">{tr('choose')}</option>
              {target.reviewers.map(r => <option key={r.id} value={r.id}>{r.name} · {r.id}</option>)}
            </select></Field>
          </div> : <Note tone="warn">{tr('noAccess')}</Note>}
          <Field label={tr('snapshot')}><textarea rows={12} readOnly value={panel.skill.content} /></Field>
          {failure && <ErrorNote>{failure}</ErrorNote>}
          <div className="button-row end"><Button type="submit" busy={busy} disabled={!target}>{tr('submit')}</Button></div>
        </form>
      </Dialog>}
      {p && <Dialog title={`${p.skillId} · ${tr(p.status)}`} wide onClose={close}>
        <div className="form">
          <p>{tr('attribution', {author: p.authorName, space: p.spaceName, reviewer: p.reviewerName})}</p>
          <Field label={tr('snapshotAt', {time: formatTime(p.created)})}><textarea rows={14} readOnly value={p.content} /></Field>
          {p.decided && <Note>{formatTime(p.decided)} · {tr(p.status)} {p.note}</Note>}
          {failure && <ErrorNote>{failure}</ErrorNote>}
          {p.status === 'pending' && (reviewing ? <>
            <Field label={tr('note')}><textarea rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} /></Field>
            <div className="button-row end">
              <Button variant="secondary" disabled={busy} onClick={() => change(proposal(p.id), 'POST', { action: 'reject', note })}>{tr('returnToAuthor')}</Button>
              <Button busy={busy} onClick={() => {
                if (confirm(tr('publishPrompt', {space: p.spaceName}))) change(proposal(p.id), 'POST', { action: 'publish', note });
              }}>{tr('publish')}</Button>
            </div>
          </> : <div className="button-row end">
            <Button variant="secondary" busy={busy} onClick={() => change(proposal(p.id), 'POST', { action: 'withdraw' })}>{tr('withdraw')}</Button>
          </div>)}
        </div>
      </Dialog>}
    </>
  );
}

export default defineWebExtension({
 pages: [{id:'team-skills', get label() { return tr('library'); }, component:TeamSkills,
  visible: state => !!state.extensions?.['example-skill-review']?.available}],
});
