import { api } from '../api';
import { useApp } from '../context';
import { useAsync } from '../hooks';
import { Badge, Button, Card, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy } from '../components/ui';
import { brand } from '../brand';

/** Daily brief time. Not a connector, but lives with the private scene. */
export function PreferencesCard() {
  const { state, run } = useApp();
  const p = state.preferences || {};
  const [busy, wrap] = useBusy();
  return (
    <Card title="偏好" subtitle="按服务器配置的时区。">
      <form
        className="form"
        key={JSON.stringify(p)}
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void wrap(() => run(() => api.savePreferences({ briefTime: String(f.get('briefTime')) }), '偏好已保存'));
        }}
      >
        <div className="form-grid">
          <Field label="每日私人简报时间" hint={`${brand.agent} 每天这个时间把简报私聊发给你。`}>
            <input name="briefTime" type="time" required defaultValue={p.briefTime || '20:00'} />
          </Field>
        </div>
        <div className="button-row"><Button type="submit" busy={busy}>保存偏好</Button></div>
      </form>
    </Card>
  );
}

/** Dashboard sign-in with Feishu: the login app (private scene) and which Feishu account counts as the owner. */
export function FeishuLoginCard() {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config('private', 'feishu_login'), []);
  const [busy, wrap] = useBusy();
  const owner = config?.ownerName;
  return (
    <Card
      title="账号与安全"
      subtitle="飞书登录看板：填写飞书自建应用，再绑定本人飞书账号。密码和动态验证码始终可用作备用。"
      actions={config && (config.configured ? <Badge tone="ok" dot>登录应用已配置</Badge> : <Badge tone="warn" dot>未配置</Badge>)}
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <>
          <form
            className="form"
            key={JSON.stringify(config)}
            onSubmit={e => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const body: Record<string, unknown> = { appId: String(f.get('appId')).trim() };
              const secret = String(f.get('appSecret') || '');
              if (secret) body.appSecret = secret;
              void wrap(async () => { if (await run(() => api.saveConfig('private', 'feishu_login', body), '飞书登录应用已保存')) reload(); });
            }}
          >
            <div className="form-grid">
              <Field label="App ID"><input name="appId" required defaultValue={config.appId || ''} /></Field>
              <SecretField name="appSecret" label="App Secret" saved={secretSaved(config, 'appSecret')} />
            </div>
            {config.callbackUrl && (
              <p className="muted small">飞书开放平台 →「安全设置」的重定向 URL 需包含：<code>{config.callbackUrl}</code>。更换 App ID 会清除已有绑定。</p>
            )}
            <div className="button-row"><Button type="submit" busy={busy}>保存</Button></div>
          </form>
          {config.configured && (
            <div className="subsection">
              <h3>本人飞书账号 {owner ? <Badge tone="ok">{owner}</Badge> : <Badge tone="warn">未绑定</Badge>}</h3>
              <p className="muted small">{owner ? '只有这个飞书账号能用飞书登录看板。' : '绑定后即可用飞书登录看板；会跳转到飞书授权。'}</p>
              <div className="button-row">
                <Button small variant="secondary" onClick={() => { location.href = '/api/auth/feishu/start?purpose=bind'; }}>
                  {owner ? '重新绑定' : '绑定飞书登录'}
                </Button>
                {owner && (
                  <Button
                    small
                    variant="danger"
                    onClick={async () => {
                      if (!window.confirm(`解除绑定后，${owner} 不能再用飞书登录看板（仍可用密码登录）。确定吗？`)) return;
                      if (await run(() => api.feishuUnbind(), '已解除飞书绑定')) reload();
                    }}
                  >
                    解除绑定
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
