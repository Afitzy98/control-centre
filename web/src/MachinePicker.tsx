import { Check, ChevronDown, Laptop, Monitor } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useMachines } from './machines';

// Which computer the agent runs on, picked like the model: a popover above the pill on a desk, a
// sheet from the bottom on a phone. Only there when MACHINES lists another computer. A dot says
// whether each answers; one that doesn't can't be picked.

export const MachineIcon = ({ local, size = 14 }: { local: boolean; size?: number }) =>
  local ? <Monitor size={size} aria-hidden /> : <Laptop size={size} aria-hidden />;

export function MachinePicker({
  machine,
  onChange,
  working = false,
}: {
  machine: string;
  onChange: (machine: string) => void;
  /** An agent is working in the chat: a move waits for its turn to end. */
  working?: boolean;
}) {
  const machines = useMachines();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  if (!machines || machines.length < 2) return null;
  // One taken out of MACHINES since the chat ran on it: shown by its id until another is picked.
  const current = machines.find((m) => m.id === machine) ?? { id: machine, name: machine, ssh: null, local: false, online: false, running: 0 };
  const label = `Runs on ${current.name}${current.online ? '' : ' (offline)'}`;

  return (
    <div className="picker-wrap" ref={ref}>
      <button
        type="button"
        className={`select-pill machine-pill ${current.local ? 'is-local' : ''}`}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
      >
        <MachineIcon local={current.local} />
        <span className="select-pill-text">{current.name}</span>
        <span className={`machine-dot ${current.online ? 'on' : ''}`} aria-hidden />
        <ChevronDown size={13} strokeWidth={2.4} className="select-pill-chev" aria-hidden />
      </button>
      {open && (
        <>
          <div className="picker-scrim" aria-hidden />
          <div className="picker" role="dialog" aria-label="Machine">
            <p className="picker-title">Runs on</p>
            <div role="listbox" aria-label="Machine" className="picker-list">
              {machines.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={m.id === current.id}
                  aria-disabled={!m.online}
                  disabled={!m.online}
                  className={`picker-row ${m.id === current.id ? 'on' : ''}`}
                  onClick={() => {
                    if (m.id !== current.id) onChange(m.id);
                    setOpen(false);
                  }}
                >
                  <MachineIcon local={m.local} size={18} />
                  <span className="picker-row-text">
                    <span className="picker-row-name">
                      {m.name} <span className={`machine-dot ${m.online ? 'on' : ''}`} aria-hidden />
                    </span>
                    <span className="picker-row-desc">
                      {m.local ? 'Where the control centre runs' : m.online ? m.ssh : `Offline${m.error ? `: ${m.error}` : ''}`}
                      {m.running > 0 && ` · ${m.running} running`}
                    </span>
                  </span>
                  {m.id === current.id && <Check size={18} strokeWidth={2.6} className="picker-check" />}
                </button>
              ))}
            </div>
            <p className="picker-hint">
              The chat stays here; the agent and its commands run on the machine picked, in the project’s folder there.
              {working && ' The agent is working now, so your next message moves it once this turn ends.'}
            </p>
            <button type="button" className="btn btn-primary picker-done" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </>
      )}
    </div>
  );
}
