import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { useAsync } from '../hooks';
import { Badge, Button, Card, Checkbox, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy } from '../components/ui';
import { brand } from '../brand';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

/** Delivery preferences for the owner’s private channel. */
export function PreferencesCard() {
  const { state, run } = useApp();
  const p = state.preferences || {};
  const owner = state.actor?.role === 'owner' && state.actor.adminView;
  const notify = p.dashboardCompleteNotice !== false;
  const briefTime = p.briefTime || '20:00';
  const [busy, wrap] = useBusy();
  const [dirty, setDirty] = useState(false);
  function changes(form: HTMLFormElement) {
    const f = new FormData(form);
    const nextTime = String(f.get('briefTime'));
    const nextNotify = f.has('dashboardCompleteNotice');
    return {
      ...(nextTime !== briefTime ? { briefTime: nextTime } : {}),
      ...(owner && nextNotify !== notify ? { dashboardCompleteNotice: nextNotify } : {}),
    };
  }
  return (
    <Card title={tr('preferences')} subtitle={tr('serverTime')}>
      <form
        className="form"
        onChange={e => setDirty(Object.keys(changes(e.currentTarget)).length > 0)}
        onSubmit={e => {
          e.preventDefault();
          const patch = changes(e.currentTarget);
          if (Object.keys(patch).length) void wrap(() => run(() => api.savePreferences(patch), tr('preferencesSaved')));
        }}
      >
        <div className="form-grid">
          <Field label={tr('briefTime')} hint={tr('briefHelp', { agent: brand.agent })}>
            <input name="briefTime" type="time" required disabled={busy} defaultValue={briefTime} />
          </Field>
          {owner && <Checkbox
            name="dashboardCompleteNotice"
            label={tr('completionNotice')}
            hint={tr('completionNoticeHint')}
            defaultChecked={notify}
            disabled={busy}
          />}
        </div>
        <div className="button-row"><Button type="submit" disabled={!dirty} busy={busy}>{tr('savePreferences')}</Button></div>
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
      title={tr('account')}
      subtitle={tr('feishuHelp')}
      actions={config && (config.configured ? <Badge tone="ok" dot>{tr('appConfigured')}</Badge> : <Badge tone="warn" dot>{tr('notConfigured')}</Badge>)}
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
              void wrap(async () => { if (await run(() => api.saveConfig('private', 'feishu_login', body), tr('appSaved'))) reload(); });
            }}
          >
            <div className="form-grid">
              <Field label={tr('appId')}><input name="appId" required defaultValue={config.appId || ''} /></Field>
              <SecretField name="appSecret" label={tr('appSecret')} saved={secretSaved(config, 'appSecret')} />
            </div>
            {config.callbackUrl && (
              <p className="muted small">{tr('redirectHelp')} <code>{config.callbackUrl}</code> {tr('appIdWarning')}</p>
            )}
            <div className="button-row"><Button type="submit" busy={busy}>{tr('save')}</Button></div>
          </form>
          {config.configured && (
            <div className="subsection">
              <h3>{tr('feishuAccount')} {owner ? <Badge tone="ok">{owner}</Badge> : <Badge tone="warn">{tr('unlinked')}</Badge>}</h3>
              <p className="muted small">{owner ? tr('onlyAccount') : tr('linkHelp')}</p>
              <div className="button-row">
                <Button small variant="secondary" onClick={() => { location.href = '/api/auth/feishu/start?purpose=bind'; }}>
                  {owner ? tr('relink') : tr('linkFeishu')}
                </Button>
                {owner && (
                  <Button
                    small
                    variant="danger"
                    onClick={async () => {
                      if (!window.confirm(tr('confirmUnlink', { owner }))) return;
                      if (await run(() => api.feishuUnbind(), tr('feishuUnlinked'))) reload();
                    }}
                  >
                    {tr('unlink')}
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
