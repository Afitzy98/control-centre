import { FoldVertical } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { tokens } from './transcript';
import type { ContextReading } from './types';

// How full the chat's context window is, beside the composer, with a way to compact it now.
// The reading is taken as each turn ends, so it's as of the agent's last reply.

interface Props {
  chatId: string;
  reading: ContextReading | null;
  /** The chat compacts once the agent finishes with the context at least this full; 0 is off. */
  autoPercent: number;
  /** The agent is working: compacting waits until it's done. */
  working: boolean;
  /** A compaction is under way. */
  compacting: boolean;
}

export function ContextPill({ chatId, reading, autoPercent, working, compacting }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  // A note about a compaction asked for lasts until it has started (or the agent stops working).
  useEffect(() => {
    if (compacting || !working) setNote(null);
  }, [compacting, working]);

  async function compact() {
    setBusy(true);
    setError(null);
    try {
      const { when } = await api<{ when: 'now' | 'after' }>(`/chats/${chatId}/compact`, { method: 'POST' });
      if (when === 'after') setNote('Compacts when the agent finishes this step.');
      else setOpen(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const percent = reading?.percent ?? null;
  // Red as it nears full: amber is kept for approvals.
  const level = (percent ?? 0) >= 90 ? 'bad' : (percent ?? 0) >= 75 ? 'warn' : 'ok';
  const label = percent === null ? 'Context not measured yet' : `Context ${percent}% full`;

  return (
    <div className="context" ref={ref}>
      <button type="button" className="usage-pills" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={label} title={label}>
        <span className={`usage-chip context-chip ${level}`}>
          {compacting ? <FoldVertical size={13} className="context-icon" aria-hidden /> : <Ring percent={percent ?? 0} />}
          {compacting ? 'compacting' : percent === null ? '–' : `${percent}%`}
        </span>
      </button>
      {open && (
        <div className="usage-pop context-pop" role="dialog" aria-label="Context window">
          <p className="usage-pop-title">Context window</p>
          {reading ? (
            <div className={`usage-window ${level}`}>
              <p className="usage-row">
                <span>
                  {tokens(reading.tokens)} of {tokens(reading.max)} tokens
                </span>
                <b>{reading.percent}%</b>
              </p>
              <span className="usage-bar" aria-hidden>
                <i style={{ width: `${Math.min(100, Math.max(reading.percent, 3))}%` }} />
              </span>
              <p className="muted">As of the agent’s last reply</p>
            </div>
          ) : (
            <p className="muted">Measured when the agent next finishes a turn.</p>
          )}
          <p className="usage-foot muted">
            {autoPercent > 0
              ? `Compacts on its own once the agent finishes with it ${autoPercent}% full or more, never in the middle of work. `
              : ''}
            Compacting swaps the conversation so far for a summary, so the agent remembers the gist with room to spare.
          </p>
          {note && <p className="context-note">{note}</p>}
          {error && <p className="error-text">{error}</p>}
          <button type="button" className="btn btn-small context-compact" onClick={compact} disabled={busy || compacting || !!note}>
            <FoldVertical size={15} aria-hidden />
            {compacting ? 'Compacting…' : working ? 'Compact when it finishes' : 'Compact now'}
          </button>
        </div>
      )}
    </div>
  );
}

/** A small ring filled to the share used. */
function Ring({ percent }: { percent: number }) {
  const r = 5;
  const c = 2 * Math.PI * r;
  return (
    <svg className="context-ring" width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <circle cx="7" cy="7" r={r} fill="none" strokeWidth="2.2" className="context-ring-track" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={`${(Math.min(100, percent) / 100) * c} ${c}`}
        transform="rotate(-90 7 7)"
        className="context-ring-fill"
      />
    </svg>
  );
}
