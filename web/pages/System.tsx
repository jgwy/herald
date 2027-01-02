import { useState } from 'react';
import { Download, HardDriveDownload } from 'lucide-react';
import { api } from '../api';
import { brand } from '../brand';
import { useApp } from '../context';
import { formatTime } from '../format';
import { Badge, Button, Card, Empty, Facts, Field, Tabs, useBusy } from '../components/ui';
import { ExtensionSlot } from '../components/ExtensionSlot';
import { PageHeader } from './PageHeader';
import { extensionAuth, extensionSettingsTabs, loadedExtensions } from '../extensions';
import { Models } from './Models';
import { Secrets } from './Secrets';
import { Mcp } from './Mcp';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

export type SystemSection = 'backup' | 'models' | 'secrets' | 'mcp' | 'skills' | 'events';

/** Backups, service facts, installed skills, executors, secrets, and the full event log. */
export default function System({ section, embedded = false }: { section?: SystemSection; embedded?: boolean }) {
  const { state, run, spaceName } = useApp();
  const [localView, setLocalView] = useState<string>(window.location.hash.startsWith('#/system/secrets') ? 'secrets' : 'backup');
  const owner = state.actor?.role === 'owner' && state.actor.adminView;
  const selected = section || localView;
  const extraTabs = embedded ? [] : extensionSettingsTabs(state);
  const { accountCards } = extensionAuth(state);
  const isCoreSection = (s: string): s is SystemSection =>
    s === 'backup' || s === 'models' || s === 'secrets' || s === 'mcp' || s === 'skills' || s === 'events';
  let view = !owner && (selected === 'mcp' || selected === 'secrets') ? 'models' : selected;
  if (!embedded && !isCoreSection(view) && !extraTabs.some(t => t.id === view)) {
    view = 'backup';
  }
  const [snapBusy, wrapSnap] = useBusy();
  const [exportBusy, wrapExport] = useBusy();
  const snapshots = state.snapshots || [];
  const skills = state.skills || [];
  const runtime = (state.runtime || {}) as Record<string, any>;
  const activeExtTab = !embedded ? extraTabs.find(t => t.id === view) : undefined;

  const titles: Record<SystemSection, { title: string; subtitle: string }> = {
    backup: { title: tr('backupService'), subtitle: tr('backupHelp') },
    models: { title: tr('harnessModels'), subtitle: tr('harnessHelp') },
    secrets: { title: tr('secrets'), subtitle: tr('secretsHelp') },
    mcp: { title: tr('mcp'), subtitle: tr('mcpHelp') },
    skills: { title: tr('skills'), subtitle: tr('skillsCount', { count: skills.length }) },
    events: { title: tr('events'), subtitle: tr('eventsHelp') },
  };

  return (
    <>
      {embedded ? (
        <PageHeader title={titles[view as SystemSection]?.title || tr('system')} subtitle={titles[view as SystemSection]?.subtitle} />
      ) : (
        <>
          <PageHeader title={tr('system')} subtitle={tr('systemHelp')} />
          <Tabs
            value={view}
            onChange={setLocalView}
            options={[
              { value: 'backup', label: tr('backupService') },
              { value: 'models', label: tr('harnesses') },
              ...(owner ? [{ value: 'secrets', label: tr('secrets') }, { value: 'mcp', label: tr('mcp') }] : []),
              { value: 'skills', label: tr('skillsTab', { count: skills.length }) },
              { value: 'events', label: tr('events') },
              ...extraTabs.map(t => ({ value: t.id, label: t.label })),
            ]}
          />
        </>
      )}

      {activeExtTab && (
        <ExtensionSlot key={`${state.actor?.userId}:${activeExtTab.id}`} name={activeExtTab.label || activeExtTab.id}>
          <activeExtTab.component />
        </ExtensionSlot>
      )}

      {view === 'secrets' && <Secrets />}
      {view === 'mcp' && <Mcp />}
      {view === 'backup' && (
        <div className="columns">
          <Card title={tr('backup')} subtitle={tr('retention')}>
            <Facts items={[
              [tr('localSnapshots'), tr('snapshotCount', { count: snapshots.length })],
              [tr('latestSnapshot'), snapshots[0] || '—'],
            ]} />
            <div className="button-row">
              <Button variant="secondary" busy={snapBusy} onClick={() => wrapSnap(() => run(() => api.snapshot(), tr('snapshotSaved')))}>
                <HardDriveDownload size={15} />{tr('createSnapshot')}
              </Button>
            </div>
            <form
              className="form boxed"
              onSubmit={e => {
                e.preventDefault();
                const form = e.currentTarget;
                const passphrase = String(new FormData(form).get('passphrase'));
                void wrapExport(() => run(async () => {
                  const blob = await api.exportBackup(passphrase);
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  const date = new Date().toLocaleDateString('en-CA', {
                    timeZone: brand.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
                  });
                  a.download = `herald-${date}.enc`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                  form.reset();
                }, tr('backupDownloaded')));
              }}
            >
              <h3>{tr('downloadBackup')}</h3>
              <p className="muted small">{tr('backupContents')}</p>
              <Field label={tr('passphrase')}>
                <input name="passphrase" type="password" minLength={16} maxLength={256} required autoComplete="new-password" />
              </Field>
              <Button type="submit" busy={exportBusy}><Download size={15} />{tr('download')}</Button>
            </form>
          </Card>
          <Card title={tr('service')}>
            <Facts items={[
              [tr('startedAt'), formatTime(runtime.started)],
              ['Node.js', runtime.node || '—'],
              [tr('feishuCli'), runtime.larkVersion ? <Badge tone="muted">{runtime.larkVersion}</Badge> : '—'],
              [tr('worker'), runtime.workerReady === undefined ? '—' : runtime.workerReady ? <Badge tone="ok">{tr('ready')}</Badge> : <Badge tone="warn">{tr('installing')}</Badge>],
              [tr('versions'), (state.harnesses || []).some(h => h.version)
                ? <span className="row wrap">{(state.harnesses || []).filter(h => h.version).map(h => <Badge key={h.id} tone="muted">{h.label} {h.version}</Badge>)}</span>
                : tr('seeHarness')],
              [tr('timeZone'), runtime.timezone || brand.timeZone],
              ...Object.entries((runtime.facts && typeof runtime.facts === 'object' ? runtime.facts : {}) as Record<string, any>).map(([k, v]): [string, string] => [k, v === null || v === undefined ? '—' : String(v)]),
            ]} />
          </Card>
          {!embedded && accountCards.map((AccountCard, i) => <AccountCard key={i} />)}
          {loadedExtensions(state).map(([name, web]) => web.system && <web.system key={name} />)}
        </div>
      )}

      {view === 'models' && <Models />}

      {view === 'skills' && (skills.length ? (
        <div className="skill-grid">
          {skills.map(s => (
            <Card key={s.id} className="skill">
              <div className="skill-head"><strong>{s.name}</strong><Badge>{s.source}</Badge></div>
              <p className="muted small clamp-4">{s.description}</p>
            </Card>
          ))}
        </div>
      ) : <Card><Empty title={tr('noSkills')} /></Card>)}

      {view === 'events' && (
        <Card subtitle={tr('recentEvents')}>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{tr('time')}</th><th>{tr('type')}</th><th>{tr('workspace')}</th><th>{tr('content')}</th></tr></thead>
              <tbody>
                {state.events.map(e => (
                  <tr key={e.id}>
                    <td className="nowrap">{formatTime(e.created)}</td>
                    <td><Badge tone={e.kind === 'error' ? 'bad' : 'muted'}>{e.kind}</Badge></td>
                    <td className="nowrap">{e.space_id ? spaceName(e.space_id) : '—'}</td>
                    <td>{e.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}
