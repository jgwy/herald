import { useEffect, useState } from 'react';
import { brand } from '../brand';

import { createTranslator } from '../i18n';
import messages from '../locales/overview';

const tr = createTranslator(messages);

/** Circular agent avatar with optional live status dot and warm monogram fallback. */
export function AgentAvatar({
  size = 34,
  src,
  name,
  className = '',
  online,
}: {
  size?: number;
  src?: string;
  name?: string;
  className?: string;
  online?: boolean;
}) {
  const url = src !== undefined ? src : brand.avatarUrl;
  const label = name || brand.agent || 'A';
  const [failed, setFailed] = useState(false);

  useEffect(() => { setFailed(false); }, [url]);

  const initial = Array.from(label.trim())[0]?.toUpperCase() || 'A';
  const fontSize = Math.max(12, Math.round(size * 0.42));

  return (
    <span
      className={`agent-avatar ${className}`.trim()}
      style={{ width: size, height: size }}
      aria-label={online === undefined ? label : tr(online ? 'online' : 'offline', { name: label })}
    >
      {url && !failed ? (
        <img
          src={url}
          alt={label}
          width={size}
          height={size}
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="agent-avatar-fallback" style={{ fontSize }} aria-hidden="true">
          {initial}
        </span>
      )}
      {online !== undefined && (
        <span className={`agent-avatar-dot ${online ? 'is-on' : ''}`} aria-hidden="true" />
      )}
    </span>
  );
}

/** Backwards-compatible brand mark wrapper used on Sidebar and Login. */
export function Logo({ size = 32, src, name }: { size?: number; src?: string; name?: string }) {
  return <AgentAvatar size={size} src={src} name={name} />;
}
