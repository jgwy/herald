import type { ReactNode } from 'react';
import { useApp } from '../context';
import { relativeTime } from '../format';
import { connectorHealth, connectorLabel } from '../scenes';
import type { ConnectorId } from '../types';
import { Badge } from '../components/ui';

/** Frame shared by every connector: name, health badge, live status line, then the form. */
export function ConnectorCard({ space, connector, description, children, extraBadge }: {
  space: string;
  connector: ConnectorId;
  description?: ReactNode;
  children: ReactNode;
  extraBadge?: ReactNode;
}) {
  const { connections } = useApp();
  const info = connections[space]?.[connector];
  const health = connectorHealth(connector, info);
  return (
    <section className="card connector">
      <header className="card-head">
        <div>
          <h2>{connectorLabel(connector, info)}</h2>
          {description && <p className="muted">{description}</p>}
        </div>
        <div className="badge-row">
          {extraBadge}
          <Badge tone={health.tone} dot>{health.label}</Badge>
        </div>
      </header>
      {(info?.detail || info?.updated) && (
        <p className="status-line">
          {info.detail}
          {info.detail && info.updated ? ' · ' : ''}
          {info.updated && <span className="muted">更新于 {relativeTime(info.updated)}</span>}
        </p>
      )}
      {children}
    </section>
  );
}

/** Split a textarea into a list of ids (one per line or comma separated). */
export function lines(value: FormDataEntryValue | null): string[] {
  return String(value || '').split(/[\n,，]/).map(s => s.trim()).filter(Boolean);
}
