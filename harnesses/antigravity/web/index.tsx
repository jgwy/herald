import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {createTranslator, useLocale, api, useApp, Badge, Button, ErrorNote, Facts, Field, useBusy, ConnectorCard, type ClaudeLogin} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);

function loginError(message: string) {
  const key = (['timeout', 'notStarted', 'incomplete'] as const).find(k => message === messages[k][1]);
  return key ? tr(key) : message;
}

const WAITING = ['starting', 'waiting_for_login'];

/** Antigravity (agy) account card in Harnesses and models (connector id 'antigravity'). */
function AntigravityConnector() {
  useLocale();
  const { state, run, refresh } = useApp();
  const x: any = state.harnesses?.find(h => h.id === 'antigravity')?.status || {};
  const [started, setStarted] = useState<ClaudeLogin | null>(null);
  const [busy, wrap] = useBusy();
  const serverIsThisLogin = !!started && !!x.login?.started && Date.parse(x.login.started) >= (started.clickedAt || 0) - 60000;
  const login = started && !serverIsThisLogin && WAITING.includes(started.phase) ? started : x.login;
  const waiting = WAITING.includes(login?.phase || '');

  useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(t);
  }, [waiting, refresh]);

  return (
    <ConnectorCard space="private" connector="antigravity" description={tr('description')}>
      <Facts items={[
        [tr('signIn'), x.agyAuthenticated ? <Badge tone="ok">{tr('signedIn')}</Badge> : <Badge tone="warn">{tr('signedOut')}</Badge>],
        [tr('version'), x.agyInstalled === false ? tr('notInstalled') : x.agyVersion || '—'],
      ]} />

      <div className="subsection">
        <h3>{x.agyAuthenticated ? tr('again') : tr('signInHeading')}</h3>
        <div className="button-row">
          <Button
            small
            variant={x.agyAuthenticated ? 'secondary' : 'primary'}
            busy={busy || login?.phase === 'starting'}
            onClick={() => wrap(() => run(async () => setStarted({ ...(await api.agyLogin()), clickedAt: Date.now() }), tr('started')))}
          >
            {tr('start')}
          </Button>
          {waiting && <span className="muted small">{tr('waiting')}</span>}
        </div>
        {login?.url && waiting && (
          <div className="auth-box">
            <a className="link" href={login.url} target="_blank" rel="noreferrer">{tr('open')}<ExternalLink size={13} /></a>
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault();
                const form = e.currentTarget;
                const code = String(new FormData(form).get('code'));
                void run(async () => {
                  await api.agyLoginCode(code);
                  form.reset();
                }, tr('submitted'));
              }}
            >
              <Field label={tr('code')}>
                <input name="code" type="password" required autoComplete="off" />
              </Field>
              <Button type="submit">{tr('finish')}</Button>
            </form>
          </div>
        )}
        {login?.error && <ErrorNote>{loginError(login.error)}</ErrorNote>}
      </div>
    </ConnectorCard>
  );
}

export default { connectors: { antigravity: () => <AntigravityConnector /> } };
