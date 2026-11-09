import { Gauge, X } from 'lucide-react';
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

/** Projects on `from` borrowing `to` until `from`'s limit resets (server/src/switch.ts). */
interface AccountSwitch {
  from: string;
  to: string;
  since: number;
  until: number | null;
  /** The limit has reset; it switches back once the agents on `to` finish. */
  due: boolean;
}

// --- One shared reading ------------------------------------------------------------

let accounts: AccountUsage[] | null = null;
let borrowed: AccountSwitch | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  try {
    const next = await api<{ accounts: AccountUsage[]; switch: AccountSwitch | null }>('/usage');
    accounts = next.accounts;
    borrowed = next.switch;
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

/** Projects on `from` run on `to` until `from` resets; refreshes every meter. */
async function borrow(from: string, to: string) {
  await api('/accounts/switch', { body: { from, to } });
  await refresh();
}

async function switchBack() {
  await api('/accounts/switch', { method: 'DELETE' });
  await refresh();
}

const labelOf = (id: string) => accounts?.find((a) => a.id === id)?.label ?? 'Personal';

/** The account a project on `account` runs on now. */
const runsOn = (account: string) => (borrowed?.from === account ? borrowed.to : account);

/** A clock time, with the day when it isn't today: "3:40 pm", "Thu 9:00 am". */
function clock(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** When a used-up account can run again: the latest reset among its used-up windows. */
function usedUpUntil(a: AccountUsage, now = Date.now()): number | null {
  const out = a.windows.filter((w) => w.resetsAt !== null && w.resetsAt > now && (w.status === 'rejected' || (w.used ?? 0) >= 100));
  return out.length ? Math.max(...out.map((w) => w.resetsAt!)) : null;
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
            <span>
              {borrowed?.from === a.id ? `on ${labelOf(borrowed.to)} · ` : ''}
              {a.windows.length ? ago(a.windows) : 'no reading yet'}
            </span>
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
  // While its account is borrowing another, the chat runs on (and counts against) that one.
  const own = runsOn(account) !== account ? account : null;
  const mine = all?.find((a) => a.id === runsOn(account)) ?? all?.[0];
  const list = mine?.windows;
  const named = (all?.length ?? 0) > 1 ? mine?.label : undefined;
  const other = all?.find((a) => a.id !== account);
  const [busy, setBusy] = useState(false);
  const act = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  if (!list?.length && !own) return null;
  const shown = list?.slice(0, 2) ?? [];
  const label = list?.length ? summary(list, named) : `${named} usage: no reading yet.`;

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
          {own !== null && (
            <p className="muted usage-borrow-note">
              Standing in for {labelOf(own)}
              {borrowed?.due ? ', whose limit has reset' : borrowed?.until ? ` until ${clock(borrowed.until)}` : ''}.
            </p>
          )}
          {list?.length === 0 && <p className="muted">No reading yet: it shows after the first run.</p>}
          {list?.map((w) => {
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
          {list?.length ? (
            <p className="usage-foot muted">
              {asOf(list)[0].toUpperCase() + asOf(list).slice(1)}. Claude Code reports usage while an agent runs, so this updates with the next run.
            </p>
          ) : null}
          {own !== null ? (
            <button type="button" className="btn btn-small btn-ghost usage-switch" disabled={busy} onClick={act(switchBack)}>
              Switch back to {labelOf(own)}
            </button>
          ) : (
            other &&
            !borrowed && (
              <button type="button" className="btn btn-small btn-ghost usage-switch" disabled={busy} onClick={act(() => borrow(account, other.id))}>
                Use {other.label} until {named} resets
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}

// --- Banner: borrowing an account while another is out of usage --------------------------

/**
 * Says when an account is used up and offers the other one for its projects; while borrowing,
 * says until when and offers to switch back; once the limit has reset with agents still running
 * on the borrowed account, says it switches back as they finish, or now.
 */
export function AccountBanner() {
  const all = useUsage();
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem('cc:borrow-nudge') ?? '');
  if (!all || all.length < 2) return null;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (borrowed) {
    const from = labelOf(borrowed.from);
    const to = labelOf(borrowed.to);
    return (
      <div className="update-bar account-bar" role="status">
        <p className="update-text">
          {borrowed.due
            ? `${from}'s limit has reset. Back on ${from} once the agents on ${to} finish.`
            : `${from} projects are on ${to}${borrowed.until ? ` until ${clock(borrowed.until)}` : ''}.`}
        </p>
        <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => act(switchBack)}>
          {borrowed.due ? 'Switch back now' : 'Switch back'}
        </button>
      </div>
    );
  }

  // An account that's used up, with another that isn't.
  const out = all.map((a) => ({ a, until: usedUpUntil(a) })).find((x) => x.until !== null);
  const spare = out && all.find((a) => a.id !== out.a.id && usedUpUntil(a) === null);
  if (!out || !spare) return null;
  const key = `${out.a.id}:${out.until}`;
  if (dismissed === key) return null;
  return (
    <div className="update-bar account-bar" role="status">
      <p className="update-text">
        {out.a.label} is out of usage until {clock(out.until!)}.
      </p>
      <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={() => act(() => borrow(out.a.id, spare.id))}>
        Use {spare.label}
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label="Not now"
        title="Not now"
        onClick={() => {
          sessionStorage.setItem('cc:borrow-nudge', key);
          setDismissed(key);
        }}
      >
        <X size={16} />
      </button>
    </div>
  );
}
