import { useEffect, useState } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { formatCount, formatTime, relativeTime, taskStatus, type Tone } from '../format';
import { useAsync } from '../hooks';
import type { CollabCall, CollabSettings } from '../types';
import { Badge, Button, Card, Checkbox, Empty, ErrorNote, Field, Loading, Tabs, useBusy, Select } from '../components/ui';
import { PageHeader } from './PageHeader';
import { brand } from '../brand';

import { createTranslator, getLocale } from '../i18n';
import messages from '../locales/overview';

const tr = createTranslator(messages);

function callStatus(c: CollabCall): { label: string; tone: Tone } {
  if (c.implicit && c.task_status === 'complete' && /^\s*(\[静默\]|静默)?\s*$/.test(c.task_result || '')) {
    return { label: tr('listenedQuietly'), tone: 'muted' };
  }
  if (c.task_id) {
    const s = taskStatus(c.task_status || '');
    return { label: c.task_status === 'complete' ? tr('replied') : s.label, tone: s.tone };
  }
  if (c.handled === 'reacted') return { label: tr('reacted'), tone: 'muted' };
  if (c.handled === 'ignored') return { label: tr('ignored'), tone: 'muted' };
  if (c.handled === 'replied') return { label: tr('replied'), tone: 'ok' };
  if (c.handled === 'budget') return { label: tr('budgetLimited'), tone: 'muted' };
  if (c.handled === 'quiet') return { label: tr('quietHours'), tone: 'muted' };
  if (c.handled === 'denied') return { label: tr('denied'), tone: 'muted' };
  if (c.handled === 'dismissed') return { label: tr('dismissed'), tone: 'muted' };
  if (c.handled) return { label: c.handled, tone: 'muted' };
  if (c.addressed) return { label: tr('unclaimed'), tone: 'warn' };
  return { label: tr('ownerMention'), tone: 'info' };
}

/** Group collaboration: who called Herald, which chats are watched, and the reply policy. */
export default function Collab() {
  const { state, run, openTask, spaceName } = useApp();
  const { data, error, reload } = useAsync(() => api.collab(), [state.actor?.userId, state.actor?.role]);
  const [view, setView] = useState<'calls' | 'chats' | 'agents' | 'settings'>('calls');
  const [busy, wrap] = useBusy();
  const canWriteAll = !state.actor || (
    !!state.actor.adminView && state.spaces.every(s => state.actor!.writableSpaces.includes(s.id))
  );
  const canWrite = canWriteAll && (data?.canWrite ?? true);

  useEffect(() => {
    const t = window.setInterval(() => !document.hidden && reload(), 30000);
    return () => window.clearInterval(t);
  }, [reload]);

  return (
    <>
      <PageHeader
        title={tr('collab')}
        subtitle={tr('collabIntro', { agent: brand.agent })}
        actions={canWrite ? (
          <Button variant="secondary" busy={busy} onClick={() => wrap(async () => { await run(() => api.pollNow(), tr('polled')); reload(); })}>
            <RefreshCw size={15} />{tr('pollNow')}
          </Button>
        ) : undefined}
      />
      {error && <ErrorNote>{error}</ErrorNote>}
      {!data ? (!error && <Loading />) : (
        <Card>
          <div className="toolbar">
            <Tabs
              value={view}
              onChange={setView}
              options={[
                { value: 'calls', label: tr('calls'), count: data.calls.filter(c => c.addressed && !c.task_id && !c.handled).length },
                { value: 'chats', label: tr('groupsWatched', { count: formatCount(data.chats.length) }) },
                { value: 'agents', label: tr('participants') },
                { value: 'settings', label: tr('replyPolicy') },
              ]}
            />
          </div>

          {view === 'calls' && (data.calls.length ? (
            <ol className="events">
              {data.calls.map((c, i) => {
                const s = callStatus(c);
                return (
                  <li key={c.id || i}>
                    <span className={`event-kind tone-${s.tone}`} />
                    <div>
                      <p>
                        {c.implicit ? <Badge>{tr('listen')}</Badge> : null}{' '}
                        <strong>{c.sender_name || tr('unknown')}</strong>
                        {c.sender_type === 'app' && <Bot size={13} className="inline-icon" />}{getLocale() === 'en' ? ': ' : '：'}{c.text}
                      </p>
                      <small className="muted">
                        {c.chat_name || tr('privateChat')} · {spaceName(c.space_id)} · {relativeTime(c.created)} ·{' '}
                        {c.task_id
                          ? <button type="button" className="link" onClick={() => openTask(c.task_id!)}>{s.label}</button>
                          : <>
                              {s.label}
                              {canWrite && c.addressed && !c.handled && c.id ? (
                                <>
                                  {' · '}
                                  <button
                                    type="button"
                                    className="link"
                                    disabled={busy}
                                    onClick={() => wrap(async () => {
                                      if (await run(() => api.dismissCall(c.id), tr('callDismissed'))) {
                                        reload();
                                      }
                                    })}
                                  >
                                    {tr('dismissCall')}
                                  </button>
                                </>
                              ) : null}
                            </>}
                      </small>
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : <Empty title={tr('noCalls', { agent: brand.agent })}>{tr('mentionTip', { agent: brand.agent })}</Empty>)}

          {view === 'chats' && (data.chats.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>{tr('group')}</th><th>{tr('workspace')}</th><th>{tr('botMember')}</th><th>{tr('messages')}</th><th>{tr('lastMessage')}</th><th>{tr('lastCheck')}</th></tr>
                </thead>
                <tbody>
                  {data.chats.map(c => (
                    <tr key={c.app_id + c.chat_id}>
                      <td>{c.name || c.chat_id}</td>
                      <td>{spaceName(c.space_id)}</td>
                      <td>{c.member ? tr('yes') : tr('no')}</td>
                      <td>{formatCount(c.messages)}</td>
                      <td>{formatTime(c.last_message)}</td>
                      <td>
                        {c.poll_error
                          ? <span title={c.poll_error}><Badge tone="bad">{tr('failed')}</Badge></span>
                          : c.polled ? relativeTime(c.polled) : tr('waiting')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty title={tr('noGroups')}>{tr('groupsTip', { agent: brand.agent })}</Empty>)}

          {view === 'agents' && (data.agents.length ? (
            <div className="table-wrap">
              <table>
                <thead><tr><th>{tr('name')}</th><th>{tr('type')}</th><th>{tr('posts')}</th><th>{tr('seen')}</th></tr></thead>
                <tbody>
                  {data.agents.map(a => (
                    <tr key={a.app_id + a.open_id}>
                      <td>{a.name}</td>
                      <td>{a.kind === 'agent' ? <Badge tone="info">{tr('agent')}</Badge> : tr('member')}</td>
                      <td>{formatCount(a.messages)}</td>
                      <td>{relativeTime(a.seen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty title={tr('noRecords')}>{tr('participantsTip')}</Empty>)}

          {view === 'settings' && <CollabSettingsForm settings={data.settings} canWrite={canWrite} onSaved={reload} />}
        </Card>
      )}
    </>
  );
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function CollabSettingsForm({ settings: s, canWrite, onSaved }: { settings: CollabSettings; canWrite: boolean; onSaved: () => void }) {
  const { run } = useApp();
  const [busy, wrap] = useBusy();
  return (
    <form
      className="form"
      key={JSON.stringify(s)}
      onSubmit={e => {
        e.preventDefault();
        if (!canWrite) return;
        const f = new FormData(e.currentTarget);
        const n = (k: string) => Number(f.get(k));
        const body: Partial<CollabSettings> = {
          pollSeconds: n('pollSeconds'),
          maxParallel: n('maxParallel'),
          botRepliesPerHour: n('botRepliesPerHour'),
          contextMessages: n('contextMessages'),
          ...(s.episodeMinutes != null && {episodeMinutes: n('episodeMinutes')}),
          rotateTokens: n('rotateK') * 1000,
          ...(s.compactMinutes != null && {compactMinutes: n('compactMinutes')}),
          ...(s.compactMinTokens != null && {compactMinTokens: n('compactMinK') * 1000}),
          maxOutputTokens: n('maxOutputTokens'),
          workEffort: String(f.get('workEffort')),
          ackEmoji: String(f.get('ackEmoji') || 'GLANCE'),
          aliases: String(f.get('aliases') || '').split(/[,，\n]/).map(x => x.trim()).filter(Boolean),
          implicitReplies: f.get('implicitReplies') === 'on',
        };
        void wrap(async () => {
          if (await run(() => api.saveCollab(body), tr('settingsSaved'))) onSaved();
        });
      }}
    >
      <h3 className="form-section">{tr('responses')}</h3>
      <div className="form-grid">
        <Field label={tr('keywords')} hint={tr('keywordsHint', { agent: brand.agent })} wide>
          <input name="aliases" defaultValue={(s.aliases || []).join(getLocale() === 'en' ? ', ' : '，')} disabled={!canWrite} />
        </Field>
        <Checkbox name="implicitReplies" label={tr('implicit')} defaultChecked={s.implicitReplies} disabled={!canWrite} />
        <Field label={tr('reaction')} hint={tr('reactionHint')}>
          <input name="ackEmoji" defaultValue={s.ackEmoji} pattern="[A-Za-z_]{2,40}" disabled={!canWrite} />
        </Field>
        <Field label={tr('hourlyLimit')} hint={tr('hourlyHint')}>
          <input name="botRepliesPerHour" type="number" min={0} max={60} defaultValue={s.botRepliesPerHour} disabled={!canWrite} />
        </Field>
      </div>

      <h3 className="form-section">{tr('concurrency')}</h3>
      <div className="form-grid">
        <Field label={tr('pollInterval')} hint={tr('pollHint')}><input name="pollSeconds" type="number" min={30} max={1800} defaultValue={s.pollSeconds} disabled={!canWrite} /></Field>
        <Field label={tr('parallelTasks')} hint={tr('parallelHint')}><input name="maxParallel" type="number" min={1} max={6} defaultValue={s.maxParallel} disabled={!canWrite} /></Field>
        <Field label={tr('recentMessages')}><input name="contextMessages" type="number" min={5} max={80} defaultValue={s.contextMessages} disabled={!canWrite} /></Field>
      </div>

      <h3 className="form-section">{tr('context')}</h3>
      <div className="form-grid">
        {s.episodeMinutes != null && <Field label={tr('topicGap')} hint={tr('topicHint')}>
          <input name="episodeMinutes" type="number" min={1} max={1440} defaultValue={s.episodeMinutes} disabled={!canWrite} />
        </Field>}
        <Field label={tr('rotateThreshold')}><input name="rotateK" type="number" min={40} max={900} defaultValue={Math.round(s.rotateTokens / 1000)} disabled={!canWrite} /></Field>
        {s.compactMinutes != null && <Field label={tr('compactDelay')} hint={tr('compactHint')}><input name="compactMinutes" type="number" min={0} max={58} defaultValue={s.compactMinutes} disabled={!canWrite} /></Field>}
        {s.compactMinTokens != null && <Field label={tr('compactThreshold')}><input name="compactMinK" type="number" min={5} max={500} defaultValue={Math.round(s.compactMinTokens / 1000)} disabled={!canWrite} /></Field>}
      </div>

      <h3 className="form-section">{tr('model')}</h3>
      <div className="form-grid">
        <Field label={tr('workEffort')}>
          <Select name="workEffort" defaultValue={s.workEffort} disabled={!canWrite}>{EFFORTS.map(x => <option key={x} value={x}>{tr(x)}</option>)}</Select>
        </Field>
        <Field label={tr('maxOutput')}><input name="maxOutputTokens" type="number" min={1000} max={32000} defaultValue={s.maxOutputTokens} disabled={!canWrite} /></Field>
      </div>
      {canWrite && (
        <div className="button-row">
          <Button type="submit" busy={busy}>{tr('saveSettings')}</Button>
        </div>
      )}
    </form>
  );
}
