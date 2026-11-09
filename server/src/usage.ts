import { ACCOUNTS, type Account } from './accounts.js';
import { db } from './db.js';

/**
 * How much of the Claude subscription is used, as Claude Code reports it during every run:
 * a rate_limit_event in the stream. The latest reading of each window is kept, so the UI
 * can show it between runs. An event looks like this (times in epoch seconds, use 0 to 1):
 *
 *   { type: 'rate_limit_event', rate_limit_info: {
 *       status: 'allowed', resetsAt: 1792332000, rateLimitType: 'five_hour',
 *       unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1792332000 },
 *                         seven_day: { utilization: 0.12, resetsAt: 1792774800 } } } }
 *
 * Without unifiedWindows only the window named in rateLimitType is known, sometimes
 * without a utilization. API-key logins have no plan limits and send none of this.
 * Each account (accounts.ts) has its own windows, kept under its own key.
 */

/** The windows we follow, in the order they're shown. */
const WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'] as const;
type WindowName = (typeof WINDOWS)[number];

export interface UsageWindow {
  name: WindowName;
  status: 'allowed' | 'allowed_warning' | 'rejected';
  /** Share used, 0 to 100, when Claude Code said. */
  used: number | null;
  /** Epoch ms. */
  resetsAt: number | null;
  seenAt: number;
}

/** The Mac's own login keeps the key it had before there were accounts. */
const key = (account: string) => (account ? `usage:${account}` : 'usage');

const isWindow = (name: string): name is WindowName => (WINDOWS as readonly string[]).includes(name);

function fraction(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(value, 0) : null;
}

/** resetsAt is in seconds; milliseconds are taken too, in case that ever changes. */
function epochMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e11 ? value : value * 1000;
}

function percent(use: number | null): number | null {
  return use === null ? null : Math.min(Math.round(use * 100), 100);
}

function load(account: string): Partial<Record<WindowName, UsageWindow>> {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key(account)) as { value: string } | undefined;
  try {
    return row ? JSON.parse(row.value) : {};
  } catch {
    return {};
  }
}

/** Keeps what one rate_limit_event says; windows it doesn't mention keep their last reading. */
export function recordRateLimit(account: string, info: unknown, now = Date.now()): void {
  if (!info || typeof info !== 'object') return;
  const i = info as Record<string, any>;
  const status: UsageWindow['status'] = ['allowed', 'allowed_warning', 'rejected'].includes(i.status) ? i.status : 'allowed';
  const named = typeof i.rateLimitType === 'string' ? i.rateLimitType : '';
  const found: Partial<Record<WindowName, UsageWindow>> = {};

  // status and resetsAt belong to the window in rateLimitType (the one nearest its limit);
  // another window is only used up if its own use reached 1.
  if (i.unifiedWindows && typeof i.unifiedWindows === 'object') {
    for (const [name, w] of Object.entries(i.unifiedWindows as Record<string, any>)) {
      if (!isWindow(name) || !w || typeof w !== 'object') continue;
      const use = fraction(w.utilization);
      const own = name === named;
      found[name] = {
        name,
        status: own ? status : status === 'rejected' && use !== null && use >= 1 ? 'rejected' : 'allowed',
        used: percent(use),
        resetsAt: epochMs(w.resetsAt) ?? (own ? epochMs(i.resetsAt) : null),
        seenAt: now,
      };
    }
  }
  if (isWindow(named) && !found[named]) {
    found[named] = { name: named, status, used: percent(fraction(i.utilization)), resetsAt: epochMs(i.resetsAt), seenAt: now };
  }
  if (!Object.keys(found).length) return;

  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key(account),
    JSON.stringify({ ...load(account), ...found }),
  );
}

/** The latest reading of each window, session and weekly first. Empty until a run reports one. */
export function readUsage(account = ''): UsageWindow[] {
  const windows = load(account);
  return WINDOWS.flatMap((name) => (windows[name] ? [windows[name]] : []));
}

/** Every account's windows, the Mac's own login first. */
export const readAllUsage = (): (Account & { windows: UsageWindow[] })[] =>
  ACCOUNTS.map((a) => ({ ...a, windows: readUsage(a.id) }));
