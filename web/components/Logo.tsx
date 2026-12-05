import { useId } from 'react';
import { brand } from '../brand';

/** Herald's mark: a tick (the name's origin) on the brand blue. The same drawing is the favicon (index.html). */
export function Logo({ size = 32 }: { size?: number }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={brand.agent}>
      <defs>
        <linearGradient id={`lg${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#4a7ff0" />
          <stop offset="1" stopColor="#2347a8" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="9" fill={`url(#lg${id})`} />
      <path d="M9.4 16.4l4.6 4.6 8.8-9.6" fill="none" stroke="#fff" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
