import { Gauge } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';

// How much of the Claude subscription is used: the session (5 hour) and weekly windows, as
// the latest run reported them. One poll feeds every meter on the page: the sidebar footer,
// the phone's overview and the pills beside the composer.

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

// --- One shared reading ------------------------------------------------------------

let windows: UsageWindow[] | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  try {
    windows = (await api<{ windows: UsageWindow[] }>('/usage')).windows;
    listeners.forEach((l) => l());
  } catch {
    // keep the last reading
  }
}

const onVisible = () => document.visibilityState === 'visible' && void refresh();

/** The latest windows, refreshed every 30 seconds while anything shows them, and on demand via `key`. */
function useUsage(key?: unknown): UsageWindow[] | null {
  const [, rerender] = useState(0);
  useEffect(() => {
    const listener = () => rerender((n) => n + 1);
    listeners.add(listener);
    if (listeners.size === 1) {
      timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), 30000);
      document.addEventListener('visibilitychange', onVisible);
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisible);
      }
    };
  }, []);
  useEffect(() => void refresh(), [key]);
  // Times like "resets in 2h" and "as of 3m ago" move on between readings.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60000);
    return () => clearInterval(t);
  }, []);
  return windows;
}

// --- Wording -----------------------------------------------------------------------------

function span(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

function describe(w: UsageWindow, now = Date.now()) {
  const reset = w.resetsAt !== null && now >= w.resetsAt;
  const usedUp = w.status === 'rejected' && !reset;
  const percent = usedUp ? 100 : reset ? null : w.used;
  const value = usedUp ? 'used up' : reset ? 'reset' : w.used !== null ? `${w.used}%` : w.status === 'allowed_warning' ? 'near limit' : 'ok';
  // Red as it nears full: amber is kept for approvals.
  const level = usedUp || (percent ?? 0) >= 90 ? 'bad' : (percent ?? 0) >= 75 || (!reset && w.status === 'allowed_warning') ? 'warn' : 'ok';
  const when = reset
    ? 'reset since this reading'
    : w.resetsAt === null
      ? 'reset time not reported'
      : `resets in ${span(w.resetsAt - now)}`;
  return { title: TITLES[w.name]?.title ?? w.name, span: TITLES[w.name]?.span ?? '', value, percent, level, when };
}

const asOf = (list: UsageWindow[]) => `as of ${span(Date.now() - Math.max(...list.map((w) => w.seenAt)))} ago`;

const summary = (list: UsageWindow[]) =>
  `${list.map((w) => {
    const d = describe(w);
    return `${d.title} ${d.value}, ${d.when}`;
  }).join('. ')}. Claude usage ${asOf(list)}.`;

function Bar({ percent, className }: { percent: number | null; className: string }) {
  return (
    <span className={className} aria-hidden>
      <i style={{ width: `${percent === null ? 0 : Math.max(percent, 3)}%` }} />
    </span>
  );
}

// --- Meters: the sidebar footer and the phone's overview ---------------------------------

/** Session and weekly, each with its share used and when it resets, and how old the reading is. */
export function UsageMeters({ className = '' }: { className?: string }) {
  const list = useUsage();
  if (!list?.length) return null;
  const shown = list.slice(0, 2);
  return (
    <section className={`meters ${className}`} aria-label="Claude usage" title={summary(list)}>
      {shown.map((w) => {
        const d = describe(w);
        return (
          <div key={w.name} className={`meter ${d.level}`}>
            <p className="meter-row">
              <span className="meter-title">{d.title}</span>
              <b>{d.value}</b>
            </p>
            <Bar percent={d.percent} className="meter-bar" />
            <p className="meter-when">{d.when}</p>
          </div>
        );
      })}
      <p className="meters-asof">Claude usage {asOf(list)}</p>
    </section>
  );
}

// --- Pills beside the composer -------------------------------------------------------------

/** Compact: the share used per window, tap for when each resets and how old the reading is. */
export function UsagePills({ refreshKey }: { refreshKey?: unknown }) {
  const list = useUsage(refreshKey);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  if (!list?.length) return null;
  const shown = list.slice(0, 2);

  return (
    <div className="usage" ref={ref}>
      <button type="button" className="usage-pills" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={summary(list)} title={summary(list)}>
        <Gauge size={14} className="usage-icon" aria-hidden />
        {shown.map((w) => {
          const d = describe(w);
          return (
            <span key={w.name} className={`usage-chip ${d.level}`}>
              <Bar percent={d.percent} className="usage-meter" />
              <span className="usage-name">{d.title} </span>
              {d.value}
            </span>
          );
        })}
      </button>
      {open && (
        <div className="usage-pop" role="dialog" aria-label="Claude usage">
          <p className="usage-pop-title">Claude subscription</p>
          {list.map((w) => {
            const d = describe(w);
            return (
              <div key={w.name} className={`usage-window ${d.level}`}>
                <p className="usage-row">
                  <span>
                    {d.title} <span className="muted">({d.span})</span>
                  </span>
                  <b>{d.value}</b>
                </p>
                <Bar percent={d.percent} className="usage-bar" />
                <p className="muted">{d.when[0].toUpperCase() + d.when.slice(1)}</p>
              </div>
            );
          })}
          <p className="usage-foot muted">
            {asOf(list)[0].toUpperCase() + asOf(list).slice(1)}. Claude Code reports usage while an agent runs, so this updates with the next run.
          </p>
        </div>
      )}
    </div>
  );
}
