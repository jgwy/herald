// Small presentational building blocks shared by every page.

import { createElement, useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { X, KeyRound, Inbox, Loader2 } from 'lucide-react';
import { formatCount, type Tone } from '../format';

import { createTranslator } from '../i18n';
import messages from '../locales/overview';

const tr = createTranslator(messages);

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({
  children, onClick, variant = 'primary', type = 'button', disabled, busy, small, title,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: ButtonVariant;
  type?: 'button' | 'submit';
  disabled?: boolean;
  busy?: boolean;
  small?: boolean;
  title?: string;
}) {
  return (
    <button
      type={type}
      title={title}
      className={`btn btn-${variant}${small ? ' btn-small' : ''}`}
      disabled={disabled || busy}
      onClick={onClick}
    >
      {busy && <Loader2 size={14} className="spin" />}
      {children}
    </button>
  );
}

/** A submit button that disables itself while the form's async handler runs. */
export function useBusy(): [boolean, (fn: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const wrap = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return [busy, wrap];
}

export function Field({ label, hint, children, wide }: { label: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <label className={wide ? 'field field-wide' : 'field'}>
      <span className="field-label">{label}</span>
      {children}
      {hint && <small className="field-hint">{hint}</small>}
    </label>
  );
}

// The browser mirrors the selected option into selectedcontent. The inner
// button is inert, so labels, validation, form submission and keyboard navigation
// all continue to use the real select.
export function Select({ children, ...props }: ComponentProps<'select'>) {
  const custom = !props.multiple && props.size === undefined &&
    typeof window !== 'undefined' && 'HTMLSelectedContentElement' in window &&
    CSS.supports('appearance: base-select');
  return (
    <select {...props} data-picker={custom || undefined}>
      {custom && <button type="button">{createElement('selectedcontent')}</button>}
      {children}
    </select>
  );
}

export function Checkbox({ name, label, defaultChecked, hint, disabled }: { name: string; label: string; defaultChecked?: boolean; hint?: string; disabled?: boolean }) {
  return (
    <label className="checkbox">
      <input type="checkbox" name={name} defaultChecked={defaultChecked} disabled={disabled} />
      <span>
        {label}
        {hint && <small className="field-hint">{hint}</small>}
      </span>
    </label>
  );
}

/**
 * Write-only secret. When a value is already stored the input is hidden behind
 * "已保存 · 替换"; leaving it hidden means the server keeps the stored value.
 */
export function SecretField({ name, label, saved, hint, placeholder, required }: {
  name: string;
  label: string;
  saved: boolean;
  hint?: string;
  placeholder?: string;
  /** Defaults to "required unless already saved". */
  required?: boolean;
}) {
  const [replacing, setReplacing] = useState(false);
  useEffect(() => setReplacing(false), [saved]);
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      {saved && !replacing ? (
        <div className="secret-saved">
          <KeyRound size={15} />
          <span>{tr('saved')}</span>
          <button type="button" className="link" onClick={() => setReplacing(true)}>{tr('replace')}</button>
        </div>
      ) : (
        <div className="secret-input">
          <input name={name} type="password" autoComplete="new-password" required={required ?? !saved} placeholder={placeholder} autoFocus={replacing} />
          {replacing && <button type="button" className="link" onClick={() => setReplacing(false)}>{tr('keep')}</button>}
        </div>
      )}
      {hint && <small className="field-hint">{hint}</small>}
    </div>
  );
}

export function Badge({ tone = 'muted', children, dot }: { tone?: Tone; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`badge badge-${tone}`}>
      {dot && <i className="badge-dot" />}
      {children}
    </span>
  );
}

export function Card({ title, subtitle, actions, children, className }: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`card ${className || ''}`}>
      {(title || actions) && (
        <header className="card-head">
          <div>
            {title && <h2>{title}</h2>}
            {subtitle && <p className="muted">{subtitle}</p>}
          </div>
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <Inbox size={22} />
      <strong>{title}</strong>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Loading({ text = tr('loading') }: { text?: string }) {
  return (
    <div className="loading-inline">
      <Loader2 size={16} className="spin" />
      {text}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return <div className="note note-bad">{children}</div>;
}

export function Note({ children, tone = 'info' }: { children: ReactNode; tone?: Tone }) {
  return <div className={`note note-${tone}`}>{children}</div>;
}

export function Stat({ label, value, foot, tone, onClick }: {
  label: string;
  value: ReactNode;
  foot?: ReactNode;
  tone?: Tone;
  onClick?: () => void;
}) {
  const className = `stat${tone ? ' stat-' + tone : ''}${onClick ? ' stat-link' : ''}`;
  const body = (
    <>
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {foot && <small className="stat-foot">{foot}</small>}
    </>
  );
  return onClick
    ? <button type="button" className={className} onClick={onClick}>{body}</button>
    : <div className={className}>{body}</div>;
}

// Let the browser dismiss the topmost open picker before its containing panel.
export function isDismissKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return false;
  return !(CSS.supports('selector(select:open)') && document.querySelector('select:open'));
}

/** Centered dialog on desktop, bottom sheet on phones. `side` makes it a right-hand drawer. */
export function Dialog({ title, onClose, children, side, wide, hasDraft }: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  side?: boolean;
  wide?: boolean;
  hasDraft?: () => boolean;
}) {
  // Anything typed into the dialog makes a stray backdrop click, Esc or × ask first instead of discarding it.
  const dirty = useRef(false);
  const close = useCallback(() => {
    if ((hasDraft ? hasDraft() : dirty.current) && !window.confirm(tr('discard'))) return;
    onClose();
  }, [onClose, hasDraft]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => isDismissKey(e) && close();
    window.addEventListener('keydown', onKey);
    document.body.classList.add('no-scroll');
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.classList.remove('no-scroll');
    };
  }, [close]);
  return (
    <div className={side ? 'overlay overlay-side' : 'overlay'} onMouseDown={close}>
      <div
        className={`dialog${side ? ' dialog-side' : ''}${wide ? ' dialog-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        onMouseDown={e => e.stopPropagation()}
        onInput={() => { dirty.current = true; }}
      >
        <header className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" aria-label={tr('close')} onClick={close}>
            <X size={18} />
          </button>
        </header>
        <div className="dialog-body">{children}</div>
      </div>
    </div>
  );
}

/** Whether a write-only secret field already holds a value. Older servers only say "configured". */
export function secretSaved(config: { saved?: string[]; configured?: boolean } | null | undefined, field: string): boolean {
  if (!config) return false;
  return Array.isArray(config.saved) ? config.saved.includes(field) : !!config.configured;
}

/** Simple segmented filter. */
export function Tabs<T extends string>({ value, options, onChange }: {
  value: T;
  options: { value: T; label: string; count?: number }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {options.map(o => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={o.value === value}
          className={o.value === value ? 'tab active' : 'tab'}
          onClick={() => onChange(o.value)}
        >
          {o.label}
          {o.count !== undefined && o.count > 0 && <span className="tab-count">{formatCount(o.count)}</span>}
        </button>
      ))}
    </div>
  );
}

/** Label/value list for read-only facts. */
export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
