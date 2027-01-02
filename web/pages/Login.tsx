import { useState } from 'react';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import { brand, tagline } from '../brand';
import { extensionAuth } from '../extensions';
import { AgentAvatar } from '../components/Logo';
import { Button, ErrorNote, Field } from '../components/ui';
import { LanguagePicker } from '../components/LanguagePicker';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

type AuthStatus = Awaited<ReturnType<typeof api.authStatus>>;
type LoginProps = Pick<AuthStatus, 'initialized' | 'feishu' | 'mode' | 'providers' | 'pendingClaim' | 'passwordlessOwner' | 'loginExtensions'> & {
  onDone: () => void;
};

function ClaimForm({ claim, onDone }: { claim: NonNullable<AuthStatus['pendingClaim']>; onDone: () => void }) {
  const owner = claim.kind === 'owner';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function finish(token?: string) {
    setBusy(true);
    setError('');
    try {
      if (token === undefined) await api.cancelClaim();
      else await api.claimIdentity(token);
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h1>{owner ? tr('claimOwner') : tr('joinTeam')}</h1>
      <p className="muted">{tr(owner ? 'ownerVerified' : 'memberVerified', { provider: claim.label })}</p>
      {error && <div role="alert"><ErrorNote>{error}</ErrorNote></div>}
      <form className="form" onSubmit={e => {
        e.preventDefault();
        void finish(String(new FormData(e.currentTarget).get('token') || '').trim());
      }}>
        <Field label={owner ? tr('setupToken') : tr('inviteCode')} hint={owner ? tr('setupLocation') : undefined}>
          <input name="token" type="password" autoComplete="off" required autoFocus />
        </Field>
        <Button type="submit" busy={busy}>{owner ? tr('confirmClaim') : tr('acceptInvite')}<ArrowRight size={15} /></Button>
        <button type="button" className="link-button" disabled={busy} onClick={() => void finish()}>{tr('cancelAndReturn')}</button>
      </form>
    </>
  );
}

/** Calm warm-paper sign-in card: dynamic providers, Feishu SSO, plugin loginExtras, and password/TOTP flow. */
export function Login({ pendingClaim, ...props }: LoginProps) {
  return (
    <div className="login">
      <div className="login-card">
        <div className="button-row end"><LanguagePicker /></div>
        <div className="login-identity">
          <AgentAvatar size={54} name={brand.agent} />
          <div className="login-identity-text">
            <strong>{brand.agent}</strong>
            <small>{tagline()}</small>
          </div>
        </div>

        {pendingClaim ? <ClaimForm claim={pendingClaim} onDone={props.onDone} /> : <Credentials {...props} />}
        {props.mode !== 'team' && <small className="login-foot"><ShieldCheck size={13} />{tr('ownerOnly')}</small>}
      </div>
    </div>
  );
}

function Credentials({
  initialized,
  feishu,
  mode = 'personal',
  providers = [],
  passwordlessOwner,
  loginExtensions,
  onDone,
}: LoginProps) {
  const isTeam = mode === 'team';
  const allowPassword = !initialized || isTeam || !passwordlessOwner;
  const available = initialized ? providers : providers.filter(p => p.ownerClaim);
  const hasExternal = (initialized && feishu) || available.length > 0;
  const [setup, setSetup] = useState<{ qr: string; secret: string } | null>(null);
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [error, setError] = useState(() => new URLSearchParams(location.search).get('login_error') || '');
  const [password, setPassword] = useState(!hasExternal && allowPassword);
  const [busy, setBusy] = useState(false);

  const loginExtras = extensionAuth(null, loginExtensions).loginExtras;
  const title = recovery ? tr('saveRecovery') : setup ? tr('setupTotp') : initialized ? tr('loginTitle', { agent: brand.agent }) : tr('setupTitle', { agent: brand.agent });
  const intro = recovery
    ? tr('recoveryHelp')
    : setup
      ? tr('totpHelp')
      : initialized
        ? (password
          ? (isTeam ? tr('teamPassword') : tr('ownerPassword'))
          : (hasExternal ? tr('selectMethod') : tr('loginUnavailable')))
        : password ? tr('setupPasswordHelp') : tr('setupClaimHelp');

  async function submit(form: HTMLFormElement) {
    const data = Object.fromEntries(new FormData(form)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      if (setup) setRecovery((await api.setupFinish(data.code)).recovery);
      else if (initialized) {
        await api.login({ username: data.username, password: data.password, code: data.code });
        onDone();
      } else {
        setSetup(await api.setup({ username: data.username, password: data.password, setupToken: data.setupToken }));
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>{title}</h1>
      <p className="muted">{intro}</p>
      {error && <div role="alert"><ErrorNote>{error}</ErrorNote></div>}
      {/还没绑定|not (?:yet )?(?:linked|bound)/i.test(error) && !password && allowPassword && (
        <p className="muted small">
          {tr('linkFirst')}
          <button type="button" className="link-button" onClick={() => setPassword(true)}>{tr('passwordSignIn')}</button>
          {tr('linkNext')}
        </p>
      )}

      {recovery ? (
        <>
          <div className="recovery">{recovery.map(c => <code key={c}>{c}</code>)}</div>
          <Button onClick={onDone}>{tr('codesSaved')}<ArrowRight size={15} /></Button>
        </>
      ) : !password ? (
        <div className="form">
          {available.map(p => (
            <Button key={p.id} onClick={() => { location.href = p.startUrl; }}>
              {p.label}{initialized && p.teamInvite && tr('inviteAvailable')}<ArrowRight size={15} />
            </Button>
          ))}
          {initialized && feishu && (
            <Button
              variant={providers.length > 0 ? 'secondary' : 'primary'}
              onClick={() => { location.href = '/api/auth/feishu/start?purpose=dashboard'; }}
            >
              {tr('feishuSignIn')}<ArrowRight size={15} />
            </Button>
          )}
          {allowPassword ? (
            <button type="button" className="link-button" onClick={() => setPassword(true)}>
              {!initialized ? tr('setupWithPassword') : isTeam ? tr('loginWithPassword') : tr('loginWithTotp')}
            </button>
          ) : <p className="muted small">{tr('externalOnly')}</p>}
        </div>
      ) : (
        <form key={setup ? 'totp' : 'credentials'} className="form" onSubmit={e => { e.preventDefault(); void submit(e.currentTarget); }}>
          {setup ? (
            <>
              <img className="qr" src={setup.qr} alt={tr('totpQr')} />
              <details>
                <summary>{tr('manualKey')}</summary>
                <code className="secret">{setup.secret}</code>
              </details>
              <Field label={tr('sixDigitCode')}>
                <input name="code" inputMode="numeric" pattern="[0-9]{6}" required autoComplete="one-time-code" autoFocus />
              </Field>
            </>
          ) : (
            <>
              {!initialized && (
                <Field label={tr('setupToken')} hint={tr('setupLocation')}>
                  <input name="setupToken" type="password" required autoComplete="off" />
                </Field>
              )}
              <Field label={tr('username')}>
                <input name="username" required maxLength={64} autoComplete="username" autoFocus />
              </Field>
              <Field label={tr('password')} hint={initialized ? undefined : tr('minPassword')}>
                <input
                  name="password"
                  type="password"
                  required
                  minLength={initialized ? 1 : 14}
                  maxLength={256}
                  autoComplete={initialized ? 'current-password' : 'new-password'}
                />
              </Field>
              {initialized && (
                <Field label={isTeam ? tr('optionalCode') : tr('requiredCode')}>
                  <input name="code" required={!isTeam} autoComplete="one-time-code" />
                </Field>
              )}
            </>
          )}
          <Button type="submit" busy={busy}>
            {setup ? tr('finishSetup') : initialized ? tr('signIn') : tr('continueSetup')}
            <ArrowRight size={15} />
          </Button>
          {setup && (
            <button type="button" className="link-button" disabled={busy}
              onClick={() => { setError(''); setSetup(null); }}>
              {tr('restartSetup')}
            </button>
          )}
          {hasExternal && !setup && (
            <button type="button" className="link-button" onClick={() => setPassword(false)}>
              {tr('otherMethods')}
            </button>
          )}
        </form>
      )}

      {loginExtras.length > 0 && (
        <div className="login-extras">
          {loginExtras.map((Extra, i) => <Extra key={i} />)}
        </div>
      )}
    </>
  );
}
