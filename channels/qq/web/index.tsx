import { useState } from 'react';
import {createTranslator, useLocale, api, useApp, useAsync, Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, SecretField, secretSaved, useBusy, ConnectorCard, RevokeButton, brand} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);

/** QQ official bot. QQ exposes no stable user names, so the owner binds by sending a code. */
export function QQConnector({ space }: { space: string }) {
  useLocale();
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'qq'), [space]);
  const [busy, wrap] = useBusy();
  const [bind, setBind] = useState<{ code: string; expiresInMinutes: number } | null>(null);

  return (
    <ConnectorCard space={space} connector="qq" description={tr('description', {agent: brand.agent})}>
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
              if (await run(() => api.saveConfig(space, 'qq', body), tr('saved'))) reload();
            });
          }}
        >
          <div className="form-grid">
            <Field label={tr('appId')}><input name="appId" required defaultValue={config.appId || ''} /></Field>
            <SecretField name="appSecret" label={tr('appSecret')} saved={secretSaved(config, 'appSecret')} />
            <Field
              label={tr('ownerId')}
              hint={tr('ownerHint')}
              wide
            >
              <input name="ownerId" defaultValue={config.ownerId || ''} />
            </Field>
          </div>
          <Checkbox name="enabled" label={tr('enable')} defaultChecked={!!config.enabled} />
          <div className="button-row">
            <Button type="submit" busy={busy}>{tr('save')}</Button>
            {config.configured && <RevokeButton space={space} kind="qq" onDone={reload} />}
          </div>
        </form>
      )}
      {config?.configured && (
        <div className="subsection">
          <h3>
            {tr('linkOwner')}{' '}
            {config.ownerId ? <Badge tone="ok">{tr('linked')}</Badge> : <Badge tone="warn">{tr('unlinked')}</Badge>}
          </h3>
          {bind ? (
            <Note>{tr('instructions', {code: bind.code, minutes: bind.expiresInMinutes})}</Note>
          ) : (
            <p className="muted small">{config.ownerId ? tr('switchAccount') : tr('linkHint')}</p>
          )}
          <Button small variant="secondary" onClick={() => run(async () => setBind(await api.qqBind(space)))}>
            {tr('generate')}
          </Button>
        </div>
      )}
    </ConnectorCard>
  );
}

// The qq channel's card on a scene's 连接 page (connector id 'qq').
export default { connectors: { qq: QQConnector } };
