import { useId } from 'react';

/** The app's mark: a terminal prompt in green and cyan on a charcoal tile. Same drawing as public/icon.svg. */
export function Logo({ size = 28 }: { size?: number }) {
  const id = useId();
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <defs>
        <linearGradient id={`${id}t`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1c2624" />
          <stop offset="1" stopColor="#0a0e0d" />
        </linearGradient>
        <linearGradient id={`${id}g`} gradientUnits="userSpaceOnUse" x1="6" y1="7" x2="18" y2="17">
          <stop offset="0" stopColor="#5ff0a0" />
          <stop offset="1" stopColor="#3cc6d6" />
        </linearGradient>
      </defs>
      <rect width="24" height="24" rx="6.5" fill={`url(#${id}t)`} />
      <rect x="0.4" y="0.4" width="23.2" height="23.2" rx="6.1" fill="none" stroke="#4ae290" strokeOpacity="0.35" strokeWidth="0.6" />
      <path d="M7 8.25l3.75 3.75L7 15.75" fill="none" stroke={`url(#${id}g)`} strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13 15.75h4.25" fill="none" stroke={`url(#${id}g)`} strokeWidth="2.3" strokeLinecap="round" />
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
