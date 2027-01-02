import { useEffect, useState } from 'react';
import {createTranslator, useLocale, api, useApp, useAsync, Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, useBusy, ConnectorCard, RevokeButton, brand, type WeixinLogin} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);

function loginError(message: string) {
  const key = (['unsafeRedirect', 'expired', 'missingCredentials', 'timeout'] as const).find(k => message === messages[k][1]);
  return key ? tr(key) : message;
}

/** WeChat through Tencent's agent (iLink bot) interface: scan to connect; the person who scans is the owner. */
export function WeixinConnector({ space }: { space: string }) {
  useLocale();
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
    <ConnectorCard space={space} connector="weixin" description={tr('description', {agent: brand.agent})}>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <>
          <div className="subsection">
            <h3>{tr('scan')} {config.configured ? <Badge tone="ok">{tr('signedIn')}</Badge> : <Badge tone="warn">{tr('signedOut')}</Badge>}</h3>
            {login?.phase === 'need_verify' ? (
              <form className="button-row" onSubmit={e => { e.preventDefault(); void run(async () => { setLogin(await api.weixinVerify(space, code)); setCode(''); }); }}>
                <Field label={tr('verificationCode')}><input value={code} onChange={e => setCode(e.target.value)} inputMode="numeric" maxLength={8} required /></Field>
                <Button type="submit" small>{tr('submit')}</Button>
              </form>
            ) : active && login?.qrImage ? (
              <div className="weixin-qr">
                <img src={login.qrImage} alt={tr('qrAlt')} width={200} height={200} />
                <p className="muted small">{login.phase === 'scanned' ? tr('scanned') : tr('scanHint')}</p>
                {login.qrUrl && <p className="small"><a href={login.qrUrl} target="_blank" rel="noreferrer">{tr('openLink')}</a></p>}
              </div>
            ) : login?.phase === 'confirmed' ? (
              <Note tone="ok">{tr('connected')}</Note>
            ) : login?.phase === 'failed' ? (
              <ErrorNote>{login.error ? loginError(login.error) : tr('failed')}</ErrorNote>
            ) : (
              <p className="muted small">{config.configured ? tr('switchHint') : tr('connectHint')}</p>
            )}
            {!active && (
              <Button small variant={config.configured ? 'secondary' : 'primary'} busy={busy}
                onClick={() => wrap(() => run(async () => setLogin(await api.weixinLogin(space)), tr('scanPrompt')))}>
                {config.configured ? tr('rescan') : tr('scan')}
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
                  if (await run(() => api.saveConfig(space, 'weixin', { enabled: f.get('enabled') === 'on', allowFrom: list }), tr('saved'))) reload();
                });
              }}
            >
              <Field label={tr('allowList')} hint={tr('allowHint', {agent: brand.agent})} wide>
                <textarea name="allowFrom" rows={2} defaultValue={allow.join('\n')} />
              </Field>
              <Checkbox name="enabled" label={tr('enable')} defaultChecked={!!config.enabled} />
              <div className="button-row">
                <Button type="submit" busy={busy}>{tr('save')}</Button>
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
