import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {createTranslator, useLocale, api, useApp, Badge, Button, ErrorNote, Facts, Field, useBusy, ConnectorCard, type ClaudeLogin} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);

function loginError(message: string) {
  const key = (['notStarted', 'incomplete'] as const).find(k => message === messages[k][1]);
  return key ? tr(key) : message;
}

const WAITING = ['starting', 'waiting_for_login'];

// The Claude Code harness's account card in Harnesses and models (connector id 'claude', declared in ../harness.ts).

/** Claude Code account (subscription). Login is the official OAuth flow. */
function ClaudeConnector() {
  useLocale();
  const { state, run, refresh } = useApp();
  const x: any = state.harnesses?.find(h => h.id === 'claude-code')?.status || {};
  const [started, setStarted] = useState<ClaudeLogin | null>(null);
  const [busy, wrap] = useBusy();
  // Once the server acknowledges this login, its phase is authoritative.
  const serverIsThisLogin = !!started && !!x.login?.started && Date.parse(x.login.started) >= (started.clickedAt || 0) - 60000;
  const login = started && !serverIsThisLogin && WAITING.includes(started.phase) ? started : x.login;
  const waiting = WAITING.includes(login?.phase || '');

  // The login helper runs out of band; poll state while it is in progress.
  useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(t);
  }, [waiting, refresh]);

  return (
    <ConnectorCard space="private" connector="claude" description={tr('description')}>
      <Facts items={[
        [tr('signIn'), x.claudeAuthenticated ? <Badge tone="ok">{tr('signedIn')}</Badge> : <Badge tone="warn">{tr('signedOut')}</Badge>],
        [tr('version'), x.claudeInstalled === false ? tr('notInstalled') : x.claudeVersion || '—'],
        ...(x.subscriptionType ? [[tr('subscription'), x.subscriptionType] as [string, string]] : []),
        ...(x.authMethod ? [[tr('method'), x.authMethod] as [string, string]] : []),
      ]} />

      <div className="subsection">
        <h3>{x.claudeAuthenticated ? tr('again') : tr('signInHeading')}</h3>
        <div className="button-row">
          <Button
            small
            variant={x.claudeAuthenticated ? 'secondary' : 'primary'}
            busy={busy || login?.phase === 'starting'}
            onClick={() => wrap(() => run(async () => setStarted({ ...(await api.claudeLogin()), clickedAt: Date.now() }), tr('started')))}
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
                  await api.claudeLoginCode(code);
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

export default { connectors: { claude: () => <ClaudeConnector /> } };
