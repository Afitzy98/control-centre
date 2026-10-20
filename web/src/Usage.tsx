import { useEffect, useRef, useState } from 'react';
import { api } from './api';

// The Claude subscription's session and weekly use, as the latest run reported it.
// Shown under the composer; tap for when each window resets.

interface UsageWindow {
  name: string;
  status: 'allowed' | 'allowed_warning' | 'rejected';
  used: number | null;
  resetsAt: number | null;
  seenAt: number;
}

const TITLES: Record<string, { title: string; span: string }> = {
  five_hour: { title: 'Session', span: '5 hours' },
  seven_day: { title: 'Weekly', span: '7 days' },
  seven_day_opus: { title: 'Weekly Opus', span: '7 days' },
  seven_day_sonnet: { title: 'Weekly Sonnet', span: '7 days' },
};

function describe(w: UsageWindow, now: number) {
  const reset = w.resetsAt !== null && now >= w.resetsAt;
  const usedUp = w.status === 'rejected' && !reset;
  const label = usedUp ? 'used up' : reset ? 'reset' : w.used !== null ? `${w.used}%` : w.status === 'allowed_warning' ? 'near limit' : 'ok';
  const level = usedUp || (!reset && (w.used ?? 0) >= 90) ? 'bad' : !reset && (w.status === 'allowed_warning' || (w.used ?? 0) >= 75) ? 'warn' : 'good';
  return { label, level, percent: reset ? 0 : w.used, reset };
}

function resetText(at: number | null, now: number): string {
  if (at === null) return 'Reset time not reported';
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (now >= at) return 'Reset since this reading';
  return new Date(now).toDateString() === d.toDateString()
    ? `Resets at ${time}`
    : `Resets ${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
}

export function UsagePills({ refreshKey }: { refreshKey?: unknown }) {
  const [windows, setWindows] = useState<UsageWindow[] | null>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const load = () => api<{ windows: UsageWindow[] }>('/usage').then((r) => setWindows(r.windows), () => {});
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), 60000);
    return () => clearInterval(timer);
  }, [refreshKey]);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  if (!windows?.length) return null;
  const now = Date.now();
  const shown = windows.slice(0, 2);
  const seen = Math.max(...windows.map((w) => w.seenAt));

  return (
    <div className="usage" ref={ref}>
      <button type="button" className="usage-pills" onClick={() => setOpen(!open)} aria-expanded={open} aria-label="Claude usage">
        {shown.map((w) => {
          const d = describe(w, now);
          return (
            <span key={w.name} className={`usage-chip ${d.level}`}>
              {d.percent !== null && (
                <span className="usage-meter" aria-hidden>
                  <i style={{ width: `${Math.max(d.percent, 4)}%` }} />
                </span>
              )}
              {TITLES[w.name]?.title ?? w.name} {d.label}
            </span>
          );
        })}
      </button>
      {open && (
        <div className="usage-pop" role="dialog" aria-label="Claude usage">
          <p className="usage-pop-title">Claude subscription</p>
          {windows.map((w) => {
            const d = describe(w, now);
            const t = TITLES[w.name] ?? { title: w.name, span: '' };
            return (
              <div key={w.name} className={`usage-window ${d.level}`}>
                <p className="usage-row">
                  <span>
                    {t.title} <span className="muted">({t.span})</span>
                  </span>
                  <b>{d.label}</b>
                </p>
                {d.percent !== null && (
                  <span className="usage-bar" aria-hidden>
                    <i style={{ width: `${Math.max(d.percent, 2)}%` }} />
                  </span>
                )}
                <p className="muted">{resetText(w.resetsAt, now)}</p>
              </div>
            );
          })}
          <p className="usage-foot muted">As Claude Code last reported it, {new Date(seen).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}.</p>
        </div>
      )}
    </div>
  );
}
