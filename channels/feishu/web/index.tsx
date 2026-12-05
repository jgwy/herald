import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {api, useApp, useAsync, Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, SecretField, secretSaved, useBusy, ConnectorCard, lines, RevokeButton, brand} from '../../../web/sdk';
/** Feishu bot for a company scene, plus the owner's user authorization (lark CLI). */
export function FeishuConnector({ space }: { space: string }) {
  const { state, run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'feishu'), [space]);
  const [busy, wrap] = useBusy();
  const isSupervisor = state.supervisor?.spaceId === space && state.supervisor?.kind === 'feishu';

  return (
    <ConnectorCard
      space={space}
      connector="feishu"
      description={`${brand.agent} 以这个机器人在本公司的群和私聊里收发消息。`}
      extraBadge={isSupervisor ? <Badge tone="info">全局入口</Badge> : undefined}
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {config?.receive && <ReceiveStatus receive={config.receive} />}
      {!config ? (!error && <Loading />) : (
        <form
          className="form"
          key={JSON.stringify(config)}
          onSubmit={e => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const body: Record<string, unknown> = {
              appId: String(f.get('appId')).trim(),
              ownerId: String(f.get('ownerId') || '').trim(),
              privateChatId: String(f.get('privateChatId') || '').trim(),
              listenChats: lines(f.get('listenChats')),
              supervisor: f.get('supervisor') === 'on',
              enabled: f.get('enabled') === 'on',
            };
            const secret = String(f.get('appSecret') || '');
            if (secret) body.appSecret = secret;
            void wrap(async () => {
              if (await run(() => api.saveConfig(space, 'feishu', body), '飞书机器人已保存')) reload();
            });
          }}
        >
          <div className="form-grid">
            <Field label="App ID"><input name="appId" required defaultValue={config.appId || ''} /></Field>
            <SecretField name="appSecret" label="App Secret" saved={secretSaved(config, 'appSecret')} />
            <Field label="本人 Open ID" hint="用平台的真实用户 ID，不是显示名。">
              <input name="ownerId" required defaultValue={config.ownerId || ''} />
            </Field>
            <Field label="本人私人会话 ID" hint="跨公司结果和敏感资料发到这里。设为全局入口时必填。">
              <input name="privateChatId" defaultValue={config.privateChatId || ''} />
            </Field>
            <Field label="额外巡检的群 ID" hint="机器人所在的群会自动巡检；这里补充机器人不在、但你在的群（只读）。每行一个。" wide>
              <textarea name="listenChats" rows={3} defaultValue={(config.listenChats || []).join('\n')} />
            </Field>
          </div>
          <Checkbox
            name="supervisor"
            label="设为本人全局入口"
            hint="你在这个机器人私聊里的指令可以跨公司处理资料。只能有一个。"
            defaultChecked={!!config.supervisor}
          />
          <Checkbox name="enabled" label="启用机器人并接收消息" defaultChecked={!!config.enabled} />
          <div className="button-row">
            <Button type="submit" busy={busy}>保存</Button>
            {config.configured && <RevokeButton space={space} kind="feishu" onDone={reload} />}
          </div>
        </form>
      )}
      {config?.configured && <LarkAuthorization space={space} />}
    </ConnectorCard>
  );
}

function LarkAuthorization({ space }: { space: string }) {
  const { run } = useApp();
  const [pending, setPending] = useState<{ url: string; qr?: string } | null>(null);
  const [status, setStatus] = useState<string>('');
  const [busy, wrap] = useBusy();
  return (
    <div className="subsection">
      <h3>飞书用户授权</h3>
      <p className="muted small">授权后 {brand.agent} 能以你的身份搜索消息、读取文档、云盘、知识库、表格和任务。</p>
      {status && <Note>{status}</Note>}
      <div className="button-row">
        <Button
          small
          variant="secondary"
          busy={busy}
          onClick={() => wrap(() => run(async () => setPending(await api.larkAuthStart(space)), '已生成授权入口'))}
        >
          {pending ? '重新生成' : '开始授权'}
        </Button>
        <Button
          small
          variant="ghost"
          onClick={() => run(async () => {
            const r = await api.larkAuthStatus(space);
            setStatus(r.ok && r.user ? `已授权：${r.user}${r.verified ? '（已验证）' : ''}` : '尚未授权或授权已失效');
          })}
        >
          检查授权状态
        </Button>
      </div>
      {pending && (
        <div className="auth-box">
          <a href={pending.url} target="_blank" rel="noreferrer" className="link">打开飞书授权页<ExternalLink size={13} /></a>
          {pending.qr && <img className="qr" src={pending.qr} alt="飞书授权二维码" />}
          <p className="muted small">在飞书页面完成授权后点下面的按钮。</p>
          <Button small busy={busy} onClick={() => wrap(() => run(async () => { await api.larkAuthFinish(space); setPending(null); }, '飞书用户授权已完成'))}>
            我已完成授权
          </Button>
        </div>
      )}
    </div>
  );
}


/** How group messages arrive, and the recommended scopes the app still lacks (one link requests them all). */
function ReceiveStatus({ receive: r }: { receive: { checked: boolean; error?: string; eventsOnly?: boolean; missing?: { scope: string; why: string }[]; applyUrl?: string | null; userElsewhere?: string[]; notInLogin?: string[]; userApplyUrl?: string | null } }) {
  if (!r.checked) return <p className="muted small">没能读取应用权限（{r.error}）；最近收到过其他机器人的推送时仍只靠推送，否则定时读取群消息。</p>;
  return (
    <div className="subsection">
      <h3>接收方式 {r.eventsOnly ? <Badge tone="ok">全部由飞书推送</Badge> : <Badge tone="warn">定时读取群消息（占 API 额度）</Badge>}</h3>
      {!!r.missing?.length && (
        <>
          <ul className="small">{r.missing.map(m => <li key={m.scope}><code>{m.scope}</code>：{m.why}</li>)}</ul>
          {r.applyUrl && <p className="small"><a href={r.applyUrl} target="_blank" rel="noreferrer">在飞书开放平台开通这些权限</a>（开通后发布新版本；免费版需管理员审核）</p>}
        </>
      )}
      {!!r.userElsewhere?.length && (
        <p className="small">用户身份权限比其他公司的应用少 {r.userElsewhere.length} 项（{r.userElsewhere.slice(0, 6).join('、')}{r.userElsewhere.length > 6 ? ' 等' : ''}）。{r.userApplyUrl && <a href={r.userApplyUrl} target="_blank" rel="noreferrer">一次开通</a>}，发布后重新做一次用户授权。</p>
      )}
      {!!r.notInLogin?.length && <p className="small">应用已开、但你的登录还没授权的用户权限 {r.notInLogin.length} 项（{r.notInLogin.slice(0, 6).join('、')}）：重新做一次下面的用户授权。</p>}
    </div>
  );
}

// The feishu channel's card on a scene's 连接 page (connector id 'feishu').
export default { connectors: { feishu: FeishuConnector } };
