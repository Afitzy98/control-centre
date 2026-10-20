import { ArrowUp, Mic, ShieldCheck, Square, X, Zap } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { SelectPill, syncAnimations } from './components';
import { FAST_HINT, type Effort } from './models';
import { ModelPicker } from './ModelPicker';
import type { Profile } from './types';
import { UsagePills } from './Usage';
import { PROFILE_LABEL, PROFILES } from './util';

/** A physical keyboard (a Mac, not a phone): Enter sends there, and adds a line on a phone. */
const hasKeyboard = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

// The Web Speech API isn't in TypeScript's DOM types yet, and Safari only has the prefixed name.
const SpeechRecognition: (new () => any) | undefined =
  typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

// iPhone browsers other than Safari expose the speech API but can't use it.
const IOS_OTHER = typeof navigator === 'undefined' ? null : /CriOS|FxiOS|EdgiOS/.exec(navigator.userAgent)?.[0];
const IOS_BROWSER: Record<string, string> = { CriOS: 'Chrome', FxiOS: 'Firefox', EdgiOS: 'Edge' };
const IS_IOS = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent);

/** What went wrong, in a sentence or two, with what to do about it. */
function dictationError(code: string): string | null {
  switch (code) {
    case 'not-allowed':
      return IS_IOS
        ? 'Microphone permission is off for this site. In Safari: aA → Website Settings → Microphone → Allow.'
        : 'Microphone permission is off for this site. Allow it in your browser’s site settings, then try again.';
    case 'service-not-allowed':
      return IS_IOS
        ? 'Speech recognition isn’t available. Turn on Settings → General → Keyboard → Enable Dictation, and use Safari: other browsers often can’t.'
        : 'Speech recognition isn’t available in this browser.';
    case 'no-speech':
    case 'aborted':
      return null; // nothing heard, or stopped on purpose: no message needed
    case 'network':
      return 'Dictation needs a connection to the speech service. Try again.';
    default:
      return 'Dictation stopped. Tap the mic to try again.';
  }
}

/** Dictation into a text field: the live transcript is appended to what was there when it started. */
function useDictation(text: string, setText: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<any>(null);

  // Fully stop: drop late results (so a sent message doesn't come back into the cleared box),
  // abort, and turn the mic off, so it never shows "Listening" beside an error.
  const stop = useCallback(() => {
    const rec = recRef.current;
    recRef.current = null;
    setListening(false);
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      rec.abort();
    } catch {
      // already stopped
    }
  }, []);

  useEffect(() => stop, [stop]);

  function start() {
    if (!SpeechRecognition) return;
    if (IOS_OTHER) {
      setError(`${IOS_BROWSER[IOS_OTHER]} on iPhone can’t use speech recognition. Open this page in Safari, or use the mic key on your keyboard.`);
      return;
    }
    stop();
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
      stop();
      setError(dictationError(e.error));
    };
    rec.onend = () => {
      if (recRef.current === rec) stop();
    };
    recRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      stop();
      setError('Dictation couldn’t start. Try again.');
    }
  }

  return { supported: Boolean(SpeechRecognition), listening, error, start, stop, dismiss: () => setError(null) };
}

// Unsent text is kept in this browser per chat, so leaving a chat doesn't lose it. Storage can be
// unavailable (private browsing), in which case drafts just aren't kept.
function readDraft(key?: string): string {
  if (!key) return '';
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(key: string | undefined, text: string): void {
  if (!key) return;
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {
    // not kept
  }
}

interface Props {
  /** Where unsent text is kept between visits, e.g. `cc:draft:chat:<id>`. */
  draftKey?: string;
  profile: Profile;
  model: string | null;
  effort?: Effort | null;
  fast?: boolean;
  placeholder: string;
  autoFocus?: boolean;
  /** The agent is busy: you can type ahead, and Send becomes Stop. */
  working?: boolean;
  onStop?: () => Promise<unknown>;
  /** Starters shown while the box is empty; tapping one fills it in. */
  suggestions?: string[];
  /** Resolves once the message is accepted; throw to keep the text and show the error. */
  onSend: (message: { prompt: string; profile: Profile; model: string; effort: Effort | ''; fast: boolean }) => Promise<void>;
}

/** The message box for new chats and follow-ups: text, dictation, send or stop, then permissions, model and usage. */
export function Composer({
  draftKey,
  profile: initialProfile,
  model: initialModel,
  effort: initialEffort,
  fast: initialFast = false,
  placeholder,
  autoFocus,
  working = false,
  onStop,
  suggestions,
  onSend,
}: Props) {
  const [prompt, setPrompt] = useState(() => readDraft(draftKey));
  const [profile, setProfile] = useState<Profile>(initialProfile);
  const [model, setModel] = useState(initialModel ?? '');
  const [effort, setEffort] = useState<Effort | ''>(initialEffort ?? '');
  const [fast, setFast] = useState(initialFast);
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

  useEffect(() => writeDraft(draftKey, prompt), [draftKey, prompt]);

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
      await onSend({ prompt, profile, model, effort, fast });
      writeDraft(draftKey, '');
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
      {message && (
        <div className="composer-note" role="alert">
          <p>{message}</p>
          <button
            type="button"
            className="note-close"
            aria-label="Dismiss"
            onClick={() => {
              setError(null);
              dictation.dismiss();
            }}
          >
            <X size={16} />
          </button>
        </div>
      )}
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
          fast={fast}
          onFast={setFast}
          onChange={(next) => {
            setModel(next.model);
            setEffort(next.effort);
          }}
        />
        <button
          type="button"
          className={`select-pill fast-toggle desk-only ${fast ? 'on' : ''}`}
          aria-pressed={fast}
          onClick={() => setFast(!fast)}
          title={`Fast mode: ${FAST_HINT}`}
        >
          <Zap size={14} aria-hidden />
          Fast
        </button>
        <UsagePills refreshKey={working} />
      </div>
    </form>
  );
}
