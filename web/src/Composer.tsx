import { ArrowUp, Mic } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Profile } from './types';
import { MODEL_SUGGESTIONS, modelLabel, PROFILE_LABEL, PROFILES } from './util';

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
  placeholder: string;
  autoFocus?: boolean;
  /** Resolves once the message is accepted; throw to keep the text and show the error. */
  onSend: (message: { prompt: string; profile: Profile; model: string }) => Promise<void>;
}

/** The message box for new chats and follow-ups: text, dictation, send, then permissions and model. */
export function Composer({ profile: initialProfile, model: initialModel, placeholder, autoFocus, onSend }: Props) {
  const [prompt, setPrompt] = useState('');
  const [profile, setProfile] = useState<Profile>(initialProfile);
  const [model, setModel] = useState(initialModel ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const dictation = useDictation(prompt, setPrompt);

  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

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
      await onSend({ prompt, profile, model });
      setPrompt('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const message = error ?? dictation.error;

  return (
    <form className="composer" onSubmit={submit}>
      {message && <p className="error-text">{message}</p>}
      <div className="composer-field">
        <textarea
          ref={ref}
          rows={1}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && void submit()}
          placeholder={dictation.listening ? 'Listening…' : placeholder}
          aria-label="Message"
        />
        {dictation.supported && (
          <button
            type="button"
            className={`mic ${dictation.listening ? 'listening' : ''}`}
            onClick={dictation.listening ? dictation.stop : dictation.start}
            aria-label={dictation.listening ? 'Stop dictation' : 'Start dictation'}
            aria-pressed={dictation.listening}
          >
            <Mic size={20} strokeWidth={2.2} />
          </button>
        )}
        <button className="send" disabled={!prompt.trim() || busy} aria-label="Send">
          <ArrowUp size={20} strokeWidth={2.4} />
        </button>
      </div>
      <div className="composer-options">
        <label className="select-pill subtle">
          <span className="visually-hidden">Permissions</span>
          <select value={profile} onChange={(e) => setProfile(e.target.value as Profile)}>
            {PROFILES.map((p) => (
              <option key={p} value={p}>
                {PROFILE_LABEL[p].name}
              </option>
            ))}
          </select>
        </label>
        <label className="select-pill subtle">
          <span className="visually-hidden">Model</span>
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">Default</option>
            {[...new Set([...MODEL_SUGGESTIONS, model].filter(Boolean))].map((m) => (
              <option key={m} value={m}>
                {modelLabel(m)}
              </option>
            ))}
          </select>
        </label>
      </div>
    </form>
  );
}
