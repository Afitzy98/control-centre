import { Gauge } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
import { api } from './api';

// How much of the Claude subscription is used: the session (5 hour) and weekly windows, as
// the latest run reported them, for each account the projects run on (the Mac's own login and
// any token accounts). One poll feeds every meter on the page: the sidebar footer and the
// overview show every account, the pills beside the composer the chat's own.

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

interface AccountUsage {
  /** '' for the Mac's own login. */
  id: string;
  label: string;
  windows: UsageWindow[];
}

// --- One shared reading ------------------------------------------------------------

let accounts: AccountUsage[] | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  try {
    accounts = (await api<{ accounts: AccountUsage[] }>('/usage')).accounts;
    listeners.forEach((l) => l());
  } catch {
    // keep the last reading
  }
}

const onVisible = () => document.visibilityState === 'visible' && void refresh();

/** Each account's latest windows, refreshed every 30 seconds while anything shows them, and on demand via `key`. */
function useUsage(key?: unknown): AccountUsage[] | null {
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
  return accounts;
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

const ago = (list: UsageWindow[]) => `${span(Date.now() - Math.max(...list.map((w) => w.seenAt)))} ago`;
const asOf = (list: UsageWindow[]) => `as of ${ago(list)}`;

const summary = (list: UsageWindow[], label = 'Claude') =>
  `${list.map((w) => {
    const d = describe(w);
    return `${d.title} ${d.value}, ${d.when}`;
  }).join('. ')}. ${label} usage ${asOf(list)}.`;

function Bar({ percent, className }: { percent: number | null; className: string }) {
  return (
    <span className={className} aria-hidden>
      <i style={{ width: `${percent === null ? 0 : Math.max(percent, 3)}%` }} />
    </span>
  );
}

// --- Meters: the sidebar footer and the phone's overview ---------------------------------

function Meter({ w }: { w: UsageWindow }) {
  const d = describe(w);
  return (
    <div className={`meter ${d.level}`}>
      <p className="meter-row">
        <span className="meter-title">{d.title}</span>
        <b>{d.value}</b>
      </p>
      <Bar percent={d.percent} className="meter-bar" />
      <p className="meter-when">{d.when}</p>
    </div>
  );
}

/**
 * Session and weekly, each with its share used and when it resets, and how old the reading is.
 * With more than one account, each gets a line with its name and the reading's age.
 */
export function UsageMeters({ className = '' }: { className?: string }) {
  const all = useUsage();
  if (!all?.some((a) => a.windows.length)) return null;
  if (all.length === 1) {
    const list = all[0].windows;
    return (
      <section className={`meters ${className}`} aria-label="Claude usage" title={summary(list)}>
        {list.slice(0, 2).map((w) => (
          <Meter key={w.name} w={w} />
        ))}
        <p className="meters-asof">Claude usage {asOf(list)}</p>
      </section>
    );
  }
  return (
    <section
      className={`meters meters-accounts ${className}`}
      aria-label="Claude usage"
      title={all.map((a) => (a.windows.length ? summary(a.windows, a.label) : `${a.label}: no reading yet.`)).join(' ')}
    >
      {all.map((a) => (
        <Fragment key={a.id}>
          <p className="meters-account">
            <span>{a.label}</span>
            <span>{a.windows.length ? ago(a.windows) : 'no reading yet'}</span>
          </p>
          {a.windows.slice(0, 2).map((w) => (
            <Meter key={w.name} w={w} />
          ))}
        </Fragment>
      ))}
    </section>
  );
}

// --- Pills beside the composer -------------------------------------------------------------

/**
 * Compact: the share used per window on the chat's account, tap for when each resets and how old
 * the reading is. With more than one account, the pills start with the account's name.
 */
export function UsagePills({ refreshKey, account = '' }: { refreshKey?: unknown; account?: string }) {
  const all = useUsage(refreshKey);
  const mine = all?.find((a) => a.id === account) ?? all?.[0];
  const list = mine?.windows;
  const named = (all?.length ?? 0) > 1 ? mine?.label : undefined;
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
  const label = summary(list, named);

  return (
    <div className="usage" ref={ref}>
      <button type="button" className="usage-pills" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={label} title={label}>
        <Gauge size={14} className="usage-icon" aria-hidden />
        {named && <span className="usage-account">{named}</span>}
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
          <p className="usage-pop-title">{named ? `${named} account` : 'Claude subscription'}</p>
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
