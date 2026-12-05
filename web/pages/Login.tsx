import { Logo } from '../components/Logo';
import { useState } from 'react';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import { brand, tagline } from '../brand';
import { Button, ErrorNote, Field } from '../components/ui';

/** Feishu sign-in (normal), plus first-run setup (password → TOTP → recovery codes) and password login as fallback. */
export function Login({ initialized, feishu, onDone }: { initialized: boolean; feishu: boolean; onDone: () => void }) {
  const [setup, setSetup] = useState<{ qr: string; secret: string } | null>(null);
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [error, setError] = useState(() => new URLSearchParams(location.search).get('login_error') || '');
  const [password, setPassword] = useState(!feishu || !initialized);
  const [busy, setBusy] = useState(false);

  const title = recovery ? '保存恢复码' : setup ? '绑定动态验证码' : initialized ? `登录 ${brand.agent}` : `初始化 ${brand.agent}`;
  const intro = recovery
    ? '恢复码只显示这一次，每个只能用一次。请存进密码管理器。'
    : setup
      ? '用身份验证器扫描二维码，然后输入六位验证码。'
      : initialized
        ? (password ? '使用管理员密码和动态验证码登录（备用方式）。' : `用${brand.owner || '主人'}本人的飞书账号登录。`)
        : '创建唯一的管理员账号，下一步绑定动态验证码。';

  async function submit(form: HTMLFormElement) {
    const data = Object.fromEntries(new FormData(form)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      if (setup) setRecovery((await api.setupFinish(data.code)).recovery);
      else if (initialized) {
        await api.login({ username: data.username, password: data.password, code: data.code });
        onDone();
      } else setSetup(await api.setup({ username: data.username, password: data.password, setupToken: data.setupToken }));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-card">
        <div className="brand static">
          <Logo />
          <span>{brand.agent}<small>{tagline()}</small></span>
        </div>
        <h1>{title}</h1>
        <p className="muted">{intro}</p>
        {error && <ErrorNote>{error}</ErrorNote>}
        {error.includes('还没绑定') && !password && (
          <p className="muted small">
            绑定要在登录后进行：先<button type="button" className="link-button" onClick={() => setPassword(true)}>用密码和动态验证码登录</button>，
            再到「个人全局记忆」场景的「账号与安全」卡片点「绑定飞书登录」。
          </p>
        )}
        {recovery ? (
          <>
            <div className="recovery">{recovery.map(c => <code key={c}>{c}</code>)}</div>
            <Button onClick={onDone}>已保存，进入控制台<ArrowRight size={15} /></Button>
          </>
        ) : !password ? (
          <div className="form">
            <Button onClick={() => { location.href = '/api/auth/feishu/start?purpose=dashboard'; }}>用飞书登录<ArrowRight size={15} /></Button>
            <button type="button" className="link-button" onClick={() => setPassword(true)}>改用密码和动态验证码</button>
          </div>
        ) : (
          <form className="form" onSubmit={e => { e.preventDefault(); void submit(e.currentTarget); }}>
            {setup ? (
              <>
                <img className="qr" src={setup.qr} alt="动态验证码二维码" />
                <details>
                  <summary>无法扫码？手动输入密钥</summary>
                  <code className="secret">{setup.secret}</code>
                </details>
                <Field label="六位验证码">
                  <input name="code" inputMode="numeric" pattern="[0-9]{6}" required autoComplete="one-time-code" autoFocus />
                </Field>
              </>
            ) : (
              <>
                {!initialized && (
                  <Field label="初始化令牌" hint="在服务器的 <数据目录>/control/setup-token 里，服务启动日志也会打印">
                    <input name="setupToken" required autoComplete="off" />
                  </Field>
                )}
                <Field label="用户名">
                  <input name="username" required maxLength={64} autoComplete="username" autoFocus />
                </Field>
                <Field label="密码" hint={initialized ? undefined : '至少 14 位'}>
                  <input
                    name="password"
                    type="password"
                    required
                    minLength={initialized ? 1 : 14}
                    maxLength={256}
                    autoComplete={initialized ? 'current-password' : 'new-password'}
                    autoFocus
                  />
                </Field>
                {initialized && (
                  <Field label="动态验证码或恢复码">
                    <input name="code" required autoComplete="one-time-code" />
                  </Field>
                )}
              </>
            )}
            <Button type="submit" busy={busy}>
              {setup ? '完成初始化' : initialized ? '登录' : '继续'}
              <ArrowRight size={15} />
            </Button>
          </form>
        )}
        <small className="login-foot"><ShieldCheck size={13} />仅本人管理 · 不开放注册</small>
      </div>
    </div>
  );
}
