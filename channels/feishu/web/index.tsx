import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {createTranslator, useLocale, getLocale, api, useApp, useAsync, Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, SecretField, secretSaved, useBusy, ConnectorCard, lines, RevokeButton, brand} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);
const scopeNames: Record<string, keyof typeof messages> = {
  'im:message.group_msg.include_bot:read': 'allMessages',
  'im:message.group_msg': 'groupMessages',
  'im:message.group_at_msg.include_bot:readonly': 'botMentions',
  'im:message.p2p_msg:readonly': 'privateMessages',
  'im:message:readonly': 'readMessages',
  'im:message:send_as_bot': 'sendMessages',
  'im:message:update': 'editMessages',
  'im:message.reactions:read': 'readReactions',
  'im:message.reactions:write_only': 'writeReactions',
  'im:resource': 'resources',
  'im:chat:readonly': 'chatInfo',
  'im:chat.members:bot_access': 'membership',
  'im:chat.members:read': 'members',
  'cardkit:card:write': 'cards',
};
function scopeList(scopes: string[]) {
  return scopes.slice(0, 6).join(getLocale() === 'en' ? ', ' : '、') + (scopes.length > 6 ? '…' : '');
}

/** Feishu bot for a company scene, plus the owner's user authorization (lark CLI). */
export function FeishuConnector({ space }: { space: string }) {
  useLocale();
  const { state, run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'feishu'), [space]);
  const [busy, wrap] = useBusy();
  const isSupervisor = state.supervisor?.spaceId === space && state.supervisor?.kind === 'feishu';

  return (
    <ConnectorCard
      space={space}
      connector="feishu"
      description={tr('description', {agent: brand.agent})}
      extraBadge={isSupervisor ? <Badge tone="info">{tr('global')}</Badge> : undefined}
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
              if (await run(() => api.saveConfig(space, 'feishu', body), tr('saved'))) reload();
            });
          }}
        >
          <div className="form-grid">
            <Field label={tr('appId')}><input name="appId" required defaultValue={config.appId || ''} /></Field>
            <SecretField name="appSecret" label={tr('appSecret')} saved={secretSaved(config, 'appSecret')} />
            <Field label={tr('ownerId')} hint={tr('ownerHint')}>
              <input name="ownerId" required defaultValue={config.ownerId || ''} />
            </Field>
            <Field label={tr('privateChat')} hint={tr('privateHint')}>
              <input name="privateChatId" defaultValue={config.privateChatId || ''} />
            </Field>
            <Field label={tr('extraGroups')} hint={tr('extraHint')} wide>
              <textarea name="listenChats" rows={3} defaultValue={(config.listenChats || []).join('\n')} />
            </Field>
          </div>
          <Checkbox
            name="supervisor"
            label={tr('supervisor')}
            hint={tr('supervisorHint')}
            defaultChecked={!!config.supervisor}
          />
          <Checkbox name="enabled" label={tr('enable')} defaultChecked={!!config.enabled} />
          <div className="button-row">
            <Button type="submit" busy={busy}>{tr('save')}</Button>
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
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.larkAuthStatus>>>();
  const [busy, wrap] = useBusy();
  return (
    <div className="subsection">
      <h3>{tr('authorization')}</h3>
      <p className="muted small">{tr('authorizationHint', {agent: brand.agent})}</p>
      {status && <Note>{status.ok && status.user
        ? tr(status.verified ? 'verified' : 'authorized', {user: status.user})
        : tr('expired')}</Note>}
      <div className="button-row">
        <Button
          small
          variant="secondary"
          busy={busy}
          onClick={() => wrap(() => run(async () => setPending(await api.larkAuthStart(space)), tr('generated')))}
        >
          {pending ? tr('regenerate') : tr('start')}
        </Button>
        <Button
          small
          variant="ghost"
          onClick={() => run(async () => {
            const r = await api.larkAuthStatus(space);
            setStatus(r);
          })}
        >
          {tr('check')}
        </Button>
      </div>
      {pending && (
        <div className="auth-box">
          <a href={pending.url} target="_blank" rel="noreferrer" className="link">{tr('open')}<ExternalLink size={13} /></a>
          {pending.qr && <img className="qr" src={pending.qr} alt={tr('qrAlt')} />}
          <p className="muted small">{tr('instructions')}</p>
          <Button small busy={busy} onClick={() => wrap(() => run(async () => { await api.larkAuthFinish(space); setPending(null); }, tr('finished')))}>
            {tr('confirm')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** How group messages arrive, and the recommended scopes the app still lacks (one link requests them all). */
function ReceiveStatus({ receive: r }: { receive: { checked: boolean; error?: string; eventsOnly?: boolean; missing?: { scope: string; why: string }[]; applyUrl?: string | null; userElsewhere?: string[]; notInLogin?: string[]; userApplyUrl?: string | null } }) {
  if (!r.checked) return <p className="muted small">{tr('readFailed', {error: r.error || tr('unknown')})}</p>;
  return (
    <div className="subsection">
      <h3>{tr('delivery')} {r.eventsOnly ? <Badge tone="ok">{tr('events')}</Badge> : <Badge tone="warn">{tr('poll')}</Badge>}</h3>
      {!!r.missing?.length && (
        <>
          <ul className="small">{r.missing.map(m => <li key={m.scope}><code>{m.scope}</code>{' · '}{scopeNames[m.scope] ? tr(scopeNames[m.scope], {agent: brand.agent}) : m.why}</li>)}</ul>
          {r.applyUrl && <p className="small"><a href={r.applyUrl} target="_blank" rel="noreferrer">{tr('apply')}</a>{' '}{tr('publish')}</p>}
        </>
      )}
      {!!r.userElsewhere?.length && (
        <p className="small">{tr('missing', {count: r.userElsewhere.length, scopes: scopeList(r.userElsewhere)})}{' '}{r.userApplyUrl && <a href={r.userApplyUrl} target="_blank" rel="noreferrer">{tr('batch')}</a>}{' '}{tr('reauthorize')}</p>
      )}
      {!!r.notInLogin?.length && <p className="small">{tr('notGranted', {count: r.notInLogin.length, scopes: scopeList(r.notInLogin)})}</p>}
    </div>
  );
}

// The feishu channel's card on a scene's 连接 page (connector id 'feishu').
export default { connectors: { feishu: FeishuConnector } };
