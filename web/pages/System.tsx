import { useState } from 'react';
import { Download, HardDriveDownload } from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { formatTime } from '../format';
import { Badge, Button, Card, Empty, Facts, Field, Tabs, useBusy } from '../components/ui';
import { PageHeader } from './PageHeader';
import { loadedExtensions } from '../extensions';
import { Models } from './Models';
import { Secrets } from './Secrets';

/** Backups, service facts, installed skills and the full event log. */
export default function System() {
  const { state, run, spaceName } = useApp();
  const [view, setView] = useState<'backup' | 'models' | 'secrets' | 'skills' | 'events'>(window.location.hash.startsWith('#/system/secrets') ? 'secrets' : 'backup');
  const [snapBusy, wrapSnap] = useBusy();
  const [exportBusy, wrapExport] = useBusy();
  const snapshots = state.snapshots || [];
  const skills = state.skills || [];
  const runtime = state.runtime || {};

  return (
    <>
      <PageHeader title="系统" subtitle="备份、服务状态、可用技能与完整运行记录。" />
      <Tabs
        value={view}
        onChange={setView}
        options={[
          { value: 'backup', label: '备份与服务' },
          { value: 'models', label: '执行器' },
          { value: 'secrets', label: '凭据' },
          { value: 'skills', label: `技能（${skills.length}）` },
          { value: 'events', label: '运行记录' },
        ]}
      />

      {view === 'secrets' && <Secrets />}
      {view === 'backup' && (
        <div className="columns">
          <Card title="备份" subtitle="空闲时每天自动保存：数据库快照保留 30 份，完整资料归档保留最近 2 份。本机快照无法应对整机损毁，请定期下载加密备份。">
            <Facts items={[
              ['本机快照', `${snapshots.length} 份`],
              ['最新快照', snapshots[0] || '—'],
            ]} />
            <div className="button-row">
              <Button variant="secondary" busy={snapBusy} onClick={() => wrapSnap(() => run(() => api.snapshot(), '快照已保存'))}>
                <HardDriveDownload size={15} />立即生成快照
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
                  a.download = `herald-${new Date().toISOString().slice(0, 10)}.enc`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                  form.reset();
                }, '加密备份已下载'));
              }}
            >
              <h3>下载完整加密备份</h3>
              <p className="muted small">包含资料、会话和恢复所需密钥，用你设置的口令加密。导出前需暂停正在执行的任务。</p>
              <Field label="导出口令（至少 16 位）">
                <input name="passphrase" type="password" minLength={16} maxLength={256} required autoComplete="new-password" />
              </Field>
              <Button type="submit" busy={exportBusy}><Download size={15} />下载</Button>
            </form>
          </Card>
          <Card title="服务">
            <Facts items={[
              ['启动时间', formatTime(runtime.started)],
              ['Node.js', runtime.node || '—'],
              ['执行容器', runtime.workerReady === undefined ? '—' : runtime.workerReady ? <Badge tone="ok">已就绪</Badge> : <Badge tone="warn">安装中</Badge>],
              ['执行器与模型', '见「模型」页签'],
              ['时区', runtime.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone],
            ]} />
          </Card>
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
      ) : <Card><Empty title="没有安装技能" /></Card>)}

      {view === 'events' && (
        <Card subtitle="最近 100 条">
          <div className="table-wrap">
            <table>
              <thead><tr><th>时间</th><th>类型</th><th>场景</th><th>内容</th></tr></thead>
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
