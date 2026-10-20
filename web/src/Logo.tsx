import { useId } from 'react';

/** The app's mark: a prompt on a violet-to-pink tile. Same drawing as public/icon.svg. */
export function Logo({ size = 28 }: { size?: number }) {
  const id = useId();
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#6f7bff" />
          <stop offset="0.5" stopColor="#9d5cff" />
          <stop offset="1" stopColor="#ff5fb4" />
        </linearGradient>
      </defs>
      <rect width="24" height="24" rx="6.5" fill={`url(#${id})`} />
      <path d="M7 8.25l3.75 3.75L7 15.75" fill="none" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13 15.75h4.25" fill="none" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" />
    </svg>
  );
}

export function Brand({ size = 28 }: { size?: number }) {
  return (
    <span className="brand">
      <Logo size={size} />
      <span className="brand-name">Control centre</span>
    </span>
  );
}
