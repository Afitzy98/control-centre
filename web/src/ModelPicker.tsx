import { Check, ChevronDown, Cpu, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { defaultLabel, EFFORT_LABEL, FAST_HINT, modelName, useModels, type Effort, type ModelOption } from './models';

// Model and effort, picked as in Claude Code's /model: the models with what each is for, then
// how hard to think. A popover above the pill on a desk, a sheet from the bottom on a phone.

const ALL_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function ModelPicker({
  model,
  effort,
  fast,
  onChange,
  onFast,
}: {
  model: string;
  effort: Effort | '';
  fast: boolean;
  onChange: (next: { model: string; effort: Effort | '' }) => void;
  onFast: (fast: boolean) => void;
}) {
  const list = useModels();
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

  const models = list?.models ?? [];
  const main = models.filter((m) => m.group === 'main');
  const other = models.filter((m) => m.group === 'other');
  // A model set elsewhere (a project default, an older chat) that the list doesn't have.
  if (model && !models.some((m) => m.value === model)) {
    main.push({ value: model, label: modelName(model, list), description: 'Set for this chat or project', efforts: ALL_EFFORTS, group: 'main' });
  }
  const current = model ? models.find((m) => m.value === model) : undefined;
  const efforts = current?.efforts ?? ALL_EFFORTS;
  const resolved = model ? modelName(model, list) : list?.defaultModel ? modelName(list.defaultModel, list) : 'Default';

  const row = (m: Pick<ModelOption, 'value' | 'label' | 'description'>) => (
    <button
      key={m.value || 'default'}
      type="button"
      role="option"
      aria-selected={model === m.value}
      className={`picker-row ${model === m.value ? 'on' : ''}`}
      onClick={() => onChange({ model: m.value, effort })}
    >
      <span className="picker-row-text">
        <span className="picker-row-name">{m.label}</span>
        <span className="picker-row-desc">{m.description}</span>
      </span>
      {model === m.value && <Check size={18} strokeWidth={2.6} className="picker-check" />}
    </button>
  );

  return (
    <div className="picker-wrap" ref={ref}>
      <button type="button" className="select-pill" onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="dialog" title="Model and effort">
        <Cpu size={14} aria-hidden />
        <span className="select-pill-text">
          {!model && <span className="pick-default">Default · </span>}
          {resolved}
          {effort && <span className="pick-effort"> · {EFFORT_LABEL[effort]}</span>}
          {fast && <span className="pick-fast"> · Fast</span>}
        </span>
        <ChevronDown size={13} strokeWidth={2.4} className="select-pill-chev" aria-hidden />
      </button>
      {open && (
        <>
          <div className="picker-scrim" aria-hidden />
          <div className="picker" role="dialog" aria-label="Model and effort">
            <p className="picker-title">Model</p>
            <div role="listbox" aria-label="Model" className="picker-list">
              {row({ value: '', label: defaultLabel(list), description: 'Whatever Claude Code is set to use' })}
              {main.map(row)}
              {other.length > 0 && (
                <details className="picker-more" open={other.some((m) => m.value === model)}>
                  <summary>Other versions</summary>
                  {other.map(row)}
                </details>
              )}
            </div>
            {efforts.length > 0 && (
              <>
                <p className="picker-title">Effort</p>
                <div className="segmented" role="radiogroup" aria-label="Effort">
                  {(['', ...efforts] as (Effort | '')[]).map((e) => (
                    <button
                      key={e || 'default'}
                      type="button"
                      role="radio"
                      aria-checked={effort === e}
                      className={effort === e ? 'on' : ''}
                      onClick={() => onChange({ model, effort: e })}
                    >
                      {e ? EFFORT_LABEL[e] : 'Default'}
                    </button>
                  ))}
                </div>
                <p className="picker-hint">How hard the model thinks before it acts. Higher is slower and uses more of your limits.</p>
              </>
            )}
            <button type="button" role="switch" aria-checked={fast} className={`switch-row ${fast ? 'on' : ''}`} onClick={() => onFast(!fast)}>
              <Zap size={18} className="switch-icon" aria-hidden />
              <span className="picker-row-text">
                <span className="picker-row-name">Fast mode</span>
                <span className="picker-row-desc">{FAST_HINT}</span>
              </span>
              <span className="switch" aria-hidden />
            </button>
            <button type="button" className="btn btn-primary picker-done" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </>
      )}
    </div>
  );
}
