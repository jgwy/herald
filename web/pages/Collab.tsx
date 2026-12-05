import { useEffect, useState } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { formatTime, relativeTime, taskStatus, type Tone } from '../format';
import { useAsync } from '../hooks';
import type { CollabCall, CollabSettings } from '../types';
import { Badge, Button, Card, Checkbox, Empty, ErrorNote, Field, Loading, Tabs, useBusy } from '../components/ui';
import { PageHeader } from './PageHeader';
import { brand } from '../brand';

function callStatus(c: CollabCall): { label: string; tone: Tone } {
  if (c.handled === 'reacted') return { label: '已点表情', tone: 'muted' };
  if (c.handled === 'ignored') return { label: '旁听略过', tone: 'muted' };
  if (c.implicit && c.task_status === 'complete' && /^\s*(\[静默\]|静默)?\s*$/.test(c.task_result || '')) {
    return { label: '旁听·静默', tone: 'muted' };
  }
  if (c.task_id) {
    const s = taskStatus(c.task_status || '');
    return { label: c.task_status === 'complete' ? '已回复' : s.label, tone: s.tone };
  }
  if (c.addressed) return { label: '未接单', tone: 'warn' };
  return { label: '@本人', tone: 'info' };
}

/** Group collaboration: who called Herald, which chats are watched, and the reply policy. */
export default function Collab() {
  const { run, openTask, spaceName } = useApp();
  const { data, error, reload } = useAsync(() => api.collab(), []);
  const [view, setView] = useState<'calls' | 'chats' | 'agents' | 'settings'>('calls');
  const [busy, wrap] = useBusy();

  useEffect(() => {
    const t = window.setInterval(() => !document.hidden && reload(), 30000);
    return () => window.clearInterval(t);
  }, [reload]);

  return (
    <>
      <PageHeader
        title="群协作"
        subtitle={`${brand.agent} 所在的群、被呼叫的记录，以及群里出现过的人和 agent。`}
        actions={
          <Button variant="secondary" busy={busy} onClick={() => wrap(async () => { await run(() => api.pollNow(), '已完成一次巡检'); reload(); })}>
            <RefreshCw size={15} />立即巡检
          </Button>
        }
      />
      {error && <ErrorNote>{error}</ErrorNote>}
      {!data ? (!error && <Loading />) : (
        <Card>
          <div className="toolbar">
            <Tabs
              value={view}
              onChange={setView}
              options={[
                { value: 'calls', label: '呼叫记录', count: data.calls.filter(c => c.addressed && !c.task_id && !c.handled).length },
                { value: 'chats', label: `巡检的群（${data.chats.length}）` },
                { value: 'agents', label: '成员与 agent' },
                { value: 'settings', label: '回复策略' },
              ]}
            />
          </div>

          {view === 'calls' && (data.calls.length ? (
            <ol className="events">
              {data.calls.map((c, i) => {
                const s = callStatus(c);
                return (
                  <li key={i}>
                    <span className={`event-kind tone-${s.tone}`} />
                    <div>
                      <p>
                        {c.implicit ? <Badge>旁听</Badge> : null}{' '}
                        <strong>{c.sender_name || '未知'}</strong>
                        {c.sender_type === 'app' && <Bot size={13} className="inline-icon" />}：{c.text}
                      </p>
                      <small className="muted">
                        {c.chat_name || '私聊'} · {spaceName(c.space_id)} · {relativeTime(c.created)} ·{' '}
                        {c.task_id
                          ? <button type="button" className="link" onClick={() => openTask(c.task_id!)}>{s.label}</button>
                          : s.label}
                      </small>
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : <Empty title={`还没有人呼叫 ${brand.agent}`}>把 {brand.agent} 拉进群并 @ 它，或回复它的消息。</Empty>)}

          {view === 'chats' && (data.chats.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>群</th><th>场景</th><th>机器人在群</th><th>消息</th><th>最近消息</th><th>巡检</th></tr>
                </thead>
                <tbody>
                  {data.chats.map(c => (
                    <tr key={c.app_id + c.chat_id}>
                      <td>{c.name || c.chat_id}</td>
                      <td>{spaceName(c.space_id)}</td>
                      <td>{c.member ? '是' : '否'}</td>
                      <td>{c.messages}</td>
                      <td>{formatTime(c.last_message)}</td>
                      <td>
                        {c.poll_error
                          ? <span title={c.poll_error}><Badge tone="bad">失败</Badge></span>
                          : c.polled ? relativeTime(c.polled) : '等待'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty title="还没有巡检的群">启用飞书机器人并完成用户授权后，{brand.agent} 会自动读取它所在的群。</Empty>)}

          {view === 'agents' && (data.agents.length ? (
            <div className="table-wrap">
              <table>
                <thead><tr><th>名称</th><th>类型</th><th>发言</th><th>最近</th></tr></thead>
                <tbody>
                  {data.agents.map(a => (
                    <tr key={a.app_id + a.open_id}>
                      <td>{a.name}</td>
                      <td>{a.kind === 'agent' ? <Badge tone="info">agent</Badge> : '成员'}</td>
                      <td>{a.messages}</td>
                      <td>{relativeTime(a.seen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty title="暂无记录">巡检后会出现群里发过言的人与 agent。</Empty>)}

          {view === 'settings' && <CollabSettingsForm settings={data.settings} onSaved={reload} />}
        </Card>
      )}
    </>
  );
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function CollabSettingsForm({ settings: s, onSaved }: { settings: CollabSettings; onSaved: () => void }) {
  const { run } = useApp();
  const [busy, wrap] = useBusy();
  return (
    <form
      className="form"
      key={JSON.stringify(s)}
      onSubmit={e => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const n = (k: string) => Number(f.get(k));
        const body: Partial<CollabSettings> = {
          pollSeconds: n('pollSeconds'),
          maxParallel: n('maxParallel'),
          botRepliesPerHour: n('botRepliesPerHour'),
          contextMessages: n('contextMessages'),
          episodeMinutes: n('episodeMinutes'),
          rotateTokens: n('rotateK') * 1000,
          compactMinutes: n('compactMinutes'),
          compactMinTokens: n('compactMinK') * 1000,
          maxOutputTokens: n('maxOutputTokens'),
          qaEffort: String(f.get('qaEffort')),
          workEffort: String(f.get('workEffort')),
          ackEmoji: String(f.get('ackEmoji') || 'GLANCE'),
          aliases: String(f.get('aliases') || '').split(/[,，\n]/).map(x => x.trim()).filter(Boolean),
          implicitReplies: f.get('implicitReplies') === 'on',
        };
        void wrap(async () => {
          if (await run(() => api.saveCollab(body), '协作设置已保存')) onSaved();
        });
      }}
    >
      <h3 className="form-section">回应</h3>
      <div className="form-grid">
        <Field label="旁听关键词" hint={`没 @ ${brand.agent} 时，消息提到这些词也会判断是否回应。逗号分隔。`} wide>
          <input name="aliases" defaultValue={(s.aliases || []).join('，')} />
        </Field>
        <Checkbox name="implicitReplies" label="开启旁听响应" defaultChecked={s.implicitReplies} />
        <Field label="接单表情" hint="默认 GLANCE；飞书不接受时改用 OnIt。">
          <input name="ackEmoji" defaultValue={s.ackEmoji} pattern="[A-Za-z_]{2,40}" />
        </Field>
        <Field label="每群每小时回复 agent 上限" hint="防止 agent 之间来回空转；一次运行花费每满 2 美元多算一次">
          <input name="botRepliesPerHour" type="number" min={0} max={60} defaultValue={s.botRepliesPerHour} />
        </Field>
      </div>

      <h3 className="form-section">巡检与并发</h3>
      <div className="form-grid">
        <Field label="巡检间隔（秒）" hint="只用于缺少「接收群内机器人消息」权限的飞书应用"><input name="pollSeconds" type="number" min={30} max={1800} defaultValue={s.pollSeconds} /></Field>
        <Field label="同时执行的任务数" hint="同一会话始终串行"><input name="maxParallel" type="number" min={1} max={6} defaultValue={s.maxParallel} /></Field>
        <Field label="携带的近期消息数"><input name="contextMessages" type="number" min={5} max={80} defaultValue={s.contextMessages} /></Field>
      </div>

      <h3 className="form-section">会话与上下文</h3>
      <div className="form-grid">
        <Field label="新话题间隔（分钟）" hint={`超过后新消息开新会话；回复 ${brand.agent} 的消息仍接原会话`}>
          <input name="episodeMinutes" type="number" min={1} max={1440} defaultValue={s.episodeMinutes} />
        </Field>
        <Field label="会话轮换阈值（千 token）"><input name="rotateK" type="number" min={40} max={900} defaultValue={Math.round(s.rotateTokens / 1000)} /></Field>
        <Field label="闲时压缩（分钟）" hint="最后一轮后多久压缩；0 关闭"><input name="compactMinutes" type="number" min={0} max={58} defaultValue={s.compactMinutes} /></Field>
        <Field label="压缩下限（千 token）"><input name="compactMinK" type="number" min={5} max={500} defaultValue={Math.round(s.compactMinTokens / 1000)} /></Field>
      </div>

      <h3 className="form-section">模型</h3>
      <div className="form-grid">
        <Field label="问答思考强度">
          <select name="qaEffort" defaultValue={s.qaEffort}>{EFFORTS.map(x => <option key={x}>{x}</option>)}</select>
        </Field>
        <Field label="工作思考强度">
          <select name="workEffort" defaultValue={s.workEffort}>{EFFORTS.map(x => <option key={x}>{x}</option>)}</select>
        </Field>
        <Field label="单次输出上限（token）"><input name="maxOutputTokens" type="number" min={1000} max={32000} defaultValue={s.maxOutputTokens} /></Field>
      </div>
      <div className="button-row">
        <Button type="submit" busy={busy}>保存设置</Button>
      </div>
    </form>
  );
}
