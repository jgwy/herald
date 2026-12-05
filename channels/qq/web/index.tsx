import { useState } from 'react';
import {api, useApp, useAsync, Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, SecretField, secretSaved, useBusy, ConnectorCard, RevokeButton, brand} from '../../../web/sdk';
/** QQ official bot. QQ exposes no stable user names, so the owner binds by sending a code. */
export function QQConnector({ space }: { space: string }) {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'qq'), [space]);
  const [busy, wrap] = useBusy();
  const [bind, setBind] = useState<{ code: string; expiresInMinutes: number } | null>(null);

  return (
    <ConnectorCard space={space} connector="qq" description={`${brand.agent} 以这个 QQ 官方机器人收发消息。`}>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <form
          className="form"
          key={JSON.stringify(config)}
          onSubmit={e => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            // Keep fields this page does not edit exactly as they are on the server.
            const body: Record<string, unknown> = {
              appId: String(f.get('appId')).trim(),
              ownerId: String(f.get('ownerId') || '').trim(),
              privateChatId: config.privateChatId || '',
              listenChats: config.listenChats || [],
              supervisor: !!config.supervisor,
              enabled: f.get('enabled') === 'on',
            };
            const secret = String(f.get('appSecret') || '');
            if (secret) body.appSecret = secret;
            void wrap(async () => {
              if (await run(() => api.saveConfig(space, 'qq', body), 'QQ 机器人已保存')) reload();
            });
          }}
        >
          <div className="form-grid">
            <Field label="App ID"><input name="appId" required defaultValue={config.appId || ''} /></Field>
            <SecretField name="appSecret" label="App Secret" saved={secretSaved(config, 'appSecret')} />
            <Field
              label="本人 QQ OpenID"
              hint="通常不用手填：保存后生成绑定码，在 QQ 私聊机器人发送即可自动绑定。"
              wide
            >
              <input name="ownerId" defaultValue={config.ownerId || ''} />
            </Field>
          </div>
          <Checkbox name="enabled" label="启用机器人并接收消息" defaultChecked={!!config.enabled} />
          <div className="button-row">
            <Button type="submit" busy={busy}>保存</Button>
            {config.configured && <RevokeButton space={space} kind="qq" onDone={reload} />}
          </div>
        </form>
      )}
      {config?.configured && (
        <div className="subsection">
          <h3>
            绑定本人 QQ{' '}
            {config.ownerId ? <Badge tone="ok">已绑定</Badge> : <Badge tone="warn">未绑定</Badge>}
          </h3>
          {bind ? (
            <Note>在 QQ 里私聊机器人发送「绑定 {bind.code}」，{bind.expiresInMinutes} 分钟内有效。</Note>
          ) : (
            <p className="muted small">{config.ownerId ? '需要换绑时重新生成绑定码。' : '生成绑定码后在 QQ 私聊里发给机器人。'}</p>
          )}
          <Button small variant="secondary" onClick={() => run(async () => setBind(await api.qqBind(space)))}>
            生成绑定码
          </Button>
        </div>
      )}
    </ConnectorCard>
  );
}

// The qq channel's card on a scene's 连接 page (connector id 'qq').
export default { connectors: { qq: QQConnector } };
