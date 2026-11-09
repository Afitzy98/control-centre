import { ACCOUNTS, isAccount } from './accounts.js';
import { db } from './db.js';
import { ValidationError } from './projects.js';
import { readUsage } from './usage.js';

/**
 * Borrowing another account while one is out of usage: "Use Personal" moves every project on
 * Work onto Personal until Work's limit resets. Then it switches back by itself, unless agents
 * are still running on the borrowed account: it waits for them (`due`, the app offers Switch
 * back now) and switches as they finish. Kept in `kv`, so a restart doesn't lose it.
 */

export interface AccountSwitch {
  from: string;
  to: string;
  since: number;
  /** When `from`'s limit resets (epoch ms); null when no reading says, so only you switch back. */
  until: number | null;
  /** The limit has reset, but agents are still running on `to`. */
  due: boolean;
}

const KEY = 'account_switch';

export function currentSwitch(): AccountSwitch | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KEY) as { value: string } | undefined;
  try {
    const s = row ? (JSON.parse(row.value) as AccountSwitch) : null;
    // An account taken out of .env since: nothing to switch.
    return s && isAccount(s.from) && isAccount(s.to) ? s : null;
  } catch {
    return null;
  }
}

function save(s: AccountSwitch | null): void {
  if (!s) db.prepare('DELETE FROM kv WHERE key = ?').run(KEY);
  else db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(s));
}

/** The account a project on `account` runs on now. */
export function effectiveAccount(account: string): string {
  const s = currentSwitch();
  return s && s.from === account ? s.to : account;
}

/**
 * When the account can be used again: the latest reset among windows that are used up, or, if
 * none is yet (switching early), the reset of the fullest one. Null without a reading.
 */
export function limitReset(account: string, now = Date.now()): number | null {
  const open = readUsage(account).filter((w) => w.resetsAt !== null && w.resetsAt > now);
  const blocked = open.filter((w) => w.status === 'rejected' || (w.used ?? 0) >= 100);
  if (blocked.length) return Math.max(...blocked.map((w) => w.resetsAt!));
  const fullest = [...open].sort((a, b) => (b.used ?? 0) - (a.used ?? 0))[0];
  return fullest?.resetsAt ?? null;
}

export function startSwitch(from: unknown, to: unknown): AccountSwitch {
  if (typeof from !== 'string' || typeof to !== 'string' || !isAccount(from) || !isAccount(to) || from === to) {
    throw new ValidationError('Pick two different accounts');
  }
  const s: AccountSwitch = { from, to, since: Date.now(), until: limitReset(from), due: false };
  save(s);
  return s;
}

export function endSwitch(): void {
  save(null);
}

/** Switches back once the limit has reset and nothing runs on the borrowed account. Called every few seconds. */
export function checkSwitch(runningOnSwitch: (s: AccountSwitch) => number, now = Date.now()): void {
  const s = currentSwitch();
  if (!s || s.until === null || now < s.until) return;
  if (runningOnSwitch(s) === 0) {
    save(null);
    console.log(`Switched back to ${label(s.from)}: its limit has reset.`);
  } else if (!s.due) {
    save({ ...s, due: true });
  }
}

const label = (id: string) => ACCOUNTS.find((a) => a.id === id)?.label ?? id;
