import { useEffect, useState } from 'react';
import {api, useApp, useAsync, Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, useBusy, ConnectorCard, RevokeButton, brand, type WeixinLogin} from '../../../web/sdk';
/** WeChat through Tencent's agent (iLink bot) interface: scan to connect; the person who scans is the owner. */
export function WeixinConnector({ space }: { space: string }) {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'weixin'), [space]);
  const [busy, wrap] = useBusy();
  const [login, setLogin] = useState<WeixinLogin | null>(null);
  const [code, setCode] = useState('');
  const active = !!login && ['waiting', 'scanned', 'need_verify'].includes(login.phase);

  // While a login is open, follow its state every 2 seconds.
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => {
      void api.weixinLoginState(space).then(s => {
        setLogin(prev => (prev?.qrImage && !s.qrImage && s.phase !== 'confirmed' ? { ...s, qrImage: prev.qrImage } : s));
        if (s.phase === 'confirmed') reload();
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [active, space, reload]);

  const allow: string[] = Array.isArray(config?.allowFrom) ? config.allowFrom : [];
  return (
    <ConnectorCard space={space} connector="weixin" description={`用微信扫码，把 ${brand.agent} 连到你的微信（腾讯的智能体接口，只支持私聊）。扫码的人就是本人，默认只有本人能和它对话。`}>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <>
          <div className="subsection">
            <h3>扫码连接 {config.configured ? <Badge tone="ok">已登录</Badge> : <Badge tone="warn">未登录</Badge>}</h3>
            {login?.phase === 'need_verify' ? (
              <form className="button-row" onSubmit={e => { e.preventDefault(); void run(async () => { setLogin(await api.weixinVerify(space, code)); setCode(''); }); }}>
                <Field label="手机微信上显示的数字"><input value={code} onChange={e => setCode(e.target.value)} inputMode="numeric" maxLength={8} required /></Field>
                <Button type="submit" small>提交</Button>
              </form>
            ) : active && login?.qrImage ? (
              <div className="weixin-qr">
                <img src={login.qrImage} alt="微信登录二维码" width={200} height={200} />
                <p className="muted small">{login.phase === 'scanned' ? '已扫码，请在手机上确认…' : '用微信扫一扫。二维码 5 分钟内有效，过期会自动刷新。'}</p>
                {login.qrUrl && <p className="small"><a href={login.qrUrl} target="_blank" rel="noreferrer">在手机上打开链接</a></p>}
              </div>
            ) : login?.phase === 'confirmed' ? (
              <Note tone="ok">已连接微信。</Note>
            ) : login?.phase === 'failed' ? (
              <ErrorNote>{login.error || '登录没有完成'}</ErrorNote>
            ) : (
              <p className="muted small">{config.configured ? '登录失效或换绑微信时重新扫码。' : '点下面的按钮，用微信扫码。'}</p>
            )}
            {!active && (
              <Button small variant={config.configured ? 'secondary' : 'primary'} busy={busy}
                onClick={() => wrap(() => run(async () => setLogin(await api.weixinLogin(space)), '请用微信扫码'))}>
                {config.configured ? '重新扫码' : '扫码连接'}
              </Button>
            )}
          </div>
          {config.configured && (
            <form
              className="form"
              key={JSON.stringify(config)}
              onSubmit={e => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const list = String(f.get('allowFrom') || '').split(/[\s,，]+/).map(s => s.trim()).filter(Boolean);
                void wrap(async () => {
                  if (await run(() => api.saveConfig(space, 'weixin', { enabled: f.get('enabled') === 'on', allowFrom: list }), '微信设置已保存')) reload();
                });
              }}
            >
              <Field label="除本人外允许对话的微信用户 ID" hint={`每行一个，形如 xxx@im.wechat；对方先给 ${brand.agent} 发消息后，运行记录里会出现他的 ID。留空就只有本人。`} wide>
                <textarea name="allowFrom" rows={2} defaultValue={allow.join('\n')} />
              </Field>
              <Checkbox name="enabled" label="启用并接收微信消息" defaultChecked={!!config.enabled} />
              <div className="button-row">
                <Button type="submit" busy={busy}>保存</Button>
                <RevokeButton space={space} kind="weixin" onDone={reload} />
              </div>
            </form>
          )}
        </>
      )}
    </ConnectorCard>
  );
}

// The weixin channel's card on a scene's 连接 page (connector id 'weixin').
export default { connectors: { weixin: WeixinConnector } };
