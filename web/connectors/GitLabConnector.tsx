import { api } from '../api';
import { useApp } from '../context';
import { useAsync } from '../hooks';
import { Button, Checkbox, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy } from '../components/ui';
import { ConnectorCard } from './ConnectorCard';
import { RevokeButton } from './RevokeButton';
import { brand } from '../brand';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

/** Company GitLab: issues, MRs, pipelines; merges and repo settings stay with people. */
export function GitLabConnector({ space }: { space: string }) {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'gitlab'), [space]);
  const [busy, wrap] = useBusy();
  return (
    <ConnectorCard
      space={space}
      connector="gitlab"
      description={tr('gitlabHelp', { agent: brand.agent })}
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <form
          className="form"
          key={JSON.stringify(config)}
          onSubmit={e => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const body: Record<string, unknown> = {
              baseUrl: String(f.get('baseUrl')).trim(),
              proxy: String(f.get('proxy') || '').trim(),
              enabled: f.get('enabled') === 'on',
            };
            const token = String(f.get('token') || '');
            if (token) body.token = token;
            void wrap(async () => {
              if (await run(() => api.saveConfig(space, 'gitlab', body), tr('gitlabSaved'))) reload();
            });
          }}
        >
          <div className="form-grid">
            <Field label={tr('gitlabUrl')}>
              <input name="baseUrl" type="url" required defaultValue={config.baseUrl || config.defaults?.baseUrl || ''} placeholder="https://gitlab.example.com" />
            </Field>
            <SecretField
              name="token"
              label={tr('accessToken')}
              saved={secretSaved(config, 'token')}
              hint={tr('tokenScope')}
            />
            <Field label={tr('proxy')} hint={tr('proxyHelp')} wide>
              <input name="proxy" defaultValue={config.configured ? config.proxy || '' : config.defaults?.proxy ?? ''} />
            </Field>
          </div>
          <Checkbox name="enabled" label={tr('enableGitlab')} defaultChecked={config.configured ? !!config.enabled : true} />
          <div className="button-row">
            <Button type="submit" busy={busy}>{tr('save')}</Button>
            {config.configured && <RevokeButton space={space} kind="gitlab" onDone={reload} />}
          </div>
        </form>
      )}
    </ConnectorCard>
  );
}
