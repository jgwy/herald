import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {api, useApp, Badge, Button, ErrorNote, Facts, Field, useBusy, ConnectorCard, type ClaudeLogin} from '../../../web/sdk';
const WAITING = ['starting', 'waiting_for_login'];

// The Claude Code harness's card on the private scene (connector id 'claude', declared in ../harness.ts).

/** Claude Code account (subscription). Login is the official OAuth flow. */
function ClaudeConnector() {
  const { state, run, refresh } = useApp();
  const x: any = state.harnesses?.find(h => h.id === 'claude-code')?.status || {};
  const [started, setStarted] = useState<ClaudeLogin | null>(null);
  const [busy, wrap] = useBusy();
  // Our own 'starting' placeholder only until the server reports the login this click started; after that the server's
  // phase wins — the helper drops the URL when it finishes, which used to leave the card spinning forever.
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
    <ConnectorCard space="private" connector="claude" description="所有场景共用的执行账号，走订阅额度，不配置 API Key。">
      <Facts items={[
        ['登录', x.claudeAuthenticated ? <Badge tone="ok">已登录</Badge> : <Badge tone="warn">未登录</Badge>],
        ['版本', x.claudeInstalled === false ? '未安装' : x.claudeVersion || '—'],
        ...(x.subscriptionType ? [['订阅', x.subscriptionType] as [string, string]] : []),
        ...(x.authMethod ? [['方式', x.authMethod] as [string, string]] : []),
      ]} />

      <div className="subsection">
        <h3>{x.claudeAuthenticated ? '重新登录' : '登录 Claude 账号'}</h3>
        <div className="button-row">
          <Button
            small
            variant={x.claudeAuthenticated ? 'secondary' : 'primary'}
            busy={busy || login?.phase === 'starting'}
            onClick={() => wrap(() => run(async () => setStarted({ ...(await api.claudeLogin()), clickedAt: Date.now() }), '已发起登录'))}
          >
            发起官方登录
          </Button>
          {waiting && <span className="muted small">等待登录完成…</span>}
        </div>
        {login?.url && waiting && (
          <div className="auth-box">
            <a className="link" href={login.url} target="_blank" rel="noreferrer">打开 Claude 登录页<ExternalLink size={13} /></a>
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault();
                const form = e.currentTarget;
                const code = String(new FormData(form).get('code'));
                void run(async () => {
                  await api.claudeLoginCode(code);
                  form.reset();
                }, '授权码已提交');
              }}
            >
              <Field label="登录页给出的授权码">
                <input name="code" type="password" required autoComplete="off" />
              </Field>
              <Button type="submit">完成登录</Button>
            </form>
          </div>
        )}
        {login?.error && <ErrorNote>{login.error}</ErrorNote>}
      </div>
    </ConnectorCard>
  );
}

export default { connectors: { claude: () => <ClaudeConnector /> } };
