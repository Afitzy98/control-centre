import { ArrowUp, Mic, ShieldCheck, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { SelectPill, syncAnimations } from './components';
import type { Effort } from './models';
import { ModelPicker } from './ModelPicker';
import type { Profile } from './types';
import { UsagePills } from './Usage';
import { PROFILE_LABEL, PROFILES } from './util';

/** A physical keyboard (a Mac, not a phone): Enter sends there, and adds a line on a phone. */
const hasKeyboard = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

// The Web Speech API isn't in TypeScript's DOM types yet, and Safari only has the prefixed name.
const SpeechRecognition: (new () => any) | undefined =
  typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

/** Dictation into a text field: the live transcript is appended to what was there when it started. */
function useDictation(text: string, setText: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<any>(null);

  const stop = useCallback(() => {
    const rec = recRef.current;
    if (!rec) return;
    // Drop any late result, so a sent message doesn't come back into the cleared box.
    rec.onresult = null;
    rec.abort();
    recRef.current = null;
    setListening(false);
  }, []);

  useEffect(() => stop, [stop]);

  function start() {
    if (!SpeechRecognition) return;
    setError(null);
    const base = text;
    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language;
    rec.onresult = (e: any) => {
      let heard = '';
      for (let i = 0; i < e.results.length; i++) heard += e.results[i][0].transcript;
      heard = heard.trim();
      if (heard) setText(base && !/\s$/.test(base) ? `${base} ${heard}` : base + heard);
    };
    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setError('Microphone access is blocked. Allow it for this site in your browser settings, then try again.');
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
        setError('Dictation stopped. Tap the mic to try again.');
      }
    };
    rec.onend = () => {
      if (recRef.current === rec) recRef.current = null;
      setListening(false);
    };
    recRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      recRef.current = null;
      setError('Dictation could not start. Try again.');
    }
  }

  return { supported: Boolean(SpeechRecognition), listening, error, start, stop };
}

interface Props {
  profile: Profile;
  model: string | null;
  effort?: Effort | null;
  placeholder: string;
  autoFocus?: boolean;
  /** The agent is busy: you can type ahead, and Send becomes Stop. */
  working?: boolean;
  onStop?: () => Promise<unknown>;
  /** Starters shown while the box is empty; tapping one fills it in. */
  suggestions?: string[];
  /** Resolves once the message is accepted; throw to keep the text and show the error. */
  onSend: (message: { prompt: string; profile: Profile; model: string; effort: Effort | '' }) => Promise<void>;
}

/** The message box for new chats and follow-ups: text, dictation, send or stop, then permissions, model and usage. */
export function Composer({
  profile: initialProfile,
  model: initialModel,
  effort: initialEffort,
  placeholder,
  autoFocus,
  working = false,
  onStop,
  suggestions,
  onSend,
}: Props) {
  const [prompt, setPrompt] = useState('');
  const [profile, setProfile] = useState<Profile>(initialProfile);
  const [model, setModel] = useState(initialModel ?? '');
  const [effort, setEffort] = useState<Effort | ''>(initialEffort ?? '');
  const [keyboard] = useState(hasKeyboard);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const dictation = useDictation(prompt, setPrompt);
  const micRef = useRef<HTMLButtonElement>(null);
  // The listening pulse keeps the same beat as every other animation on the page.
  useEffect(() => syncAnimations(micRef.current), [dictation.listening]);

  useEffect(() => {
    if (autoFocus && window.matchMedia('(pointer: fine)').matches) ref.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    if (!working) setStopping(false);
  }, [working]);

  // Grow with the text, up to a limit.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [prompt]);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!prompt.trim() || busy) return;
    dictation.stop();
    setBusy(true);
    setError(null);
    try {
      await onSend({ prompt, profile, model, effort });
      setPrompt('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    if (!onStop) return;
    setStopping(true);
    try {
      await onStop();
    } catch (err) {
      setError((err as Error).message);
      setStopping(false);
    }
  }

  const message = error ?? dictation.error;
  const keys = keyboard ? '. Enter to send, Shift+Enter for a new line' : '';
  const hint = dictation.listening
    ? 'Listening…'
    : stopping
      ? 'Stopping…'
      : working
        ? placeholder
        : `${placeholder}${keys}`;

  // Cmd or Ctrl+Enter sends anywhere; plain Enter only with a physical keyboard. Never while an
  // input method is still composing, or a Japanese or Chinese word would go half-typed.
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || (keyboard && !e.shiftKey && !e.altKey)) {
      e.preventDefault();
      void submit();
    }
  }

  return (
    <form className="composer" onSubmit={submit}>
      {message && <p className="error-text">{message}</p>}
      {suggestions && !prompt && (
        <div className="chips">
          {suggestions.map((q) => (
            <button key={q} type="button" className="chip" onClick={() => setPrompt(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
      <div className={`composer-field ${working ? 'is-working' : ''}`}>
        <textarea
          ref={ref}
          rows={1}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={onKeyDown}
          enterKeyHint={keyboard ? 'send' : 'enter'}
          placeholder={hint}
          aria-label="Message"
        />
        {dictation.supported && (
          <button
            type="button"
            ref={micRef}
            className={`mic ${dictation.listening ? 'listening' : ''}`}
            onClick={dictation.listening ? dictation.stop : dictation.start}
            aria-label={dictation.listening ? 'Stop dictation' : 'Start dictation'}
            aria-pressed={dictation.listening}
          >
            <Mic size={20} strokeWidth={2.2} />
          </button>
        )}
        {working && (
          <button type="button" className="send stop" onClick={stop} disabled={stopping || !onStop} aria-label="Stop the agent" title="Stop the agent">
            <Square size={14} fill="currentColor" strokeWidth={0} />
          </button>
        )}
        <button className="send" disabled={!prompt.trim() || busy} aria-label={working ? 'Send to the agent' : 'Send'}>
          <ArrowUp size={20} strokeWidth={2.4} />
        </button>
      </div>
      <div className="composer-options">
        <SelectPill
          label="Permissions"
          icon={<ShieldCheck size={14} aria-hidden />}
          value={profile}
          options={PROFILES.map((p) => ({ value: p, label: PROFILE_LABEL[p].name }))}
          onChange={setProfile}
        />
        <ModelPicker
          model={model}
          effort={effort}
          onChange={(next) => {
            setModel(next.model);
            setEffort(next.effort);
          }}
        />
        <UsagePills refreshKey={working} />
      </div>
    </form>
  );
}
