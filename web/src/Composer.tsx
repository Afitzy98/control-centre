import { ArrowUp, AudioLines, ImagePlus, Mic, ShieldCheck, Square, X, Zap } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useAttachments } from './attachments';
import { SelectPill, Spinner, syncAnimations } from './components';
import { FAST_HINT, type Effort } from './models';
import { ModelPicker } from './ModelPicker';
import type { Profile } from './types';
import { UsagePills } from './Usage';
import { unlockMic } from './mic';
import { CAN_CALL, recognitionBlocked, recognitionError, SpeechRecognition, unlockSpeech } from './speech';
import { PROFILE_LABEL, PROFILES } from './util';

/** A physical keyboard (a Mac, not a phone): Enter sends there, and adds a line on a phone. */
const hasKeyboard = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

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
    const blocked = recognitionBlocked();
    if (blocked) return void setError(blocked);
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
      setError(recognitionError(e.error));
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
  /** Starts a voice call; offered in Send's place while the box is empty. */
  onCall?: () => void;
  /** Shown beside the usage pills: the chat's context meter. */
  extra?: ReactNode;
  /** Resolves once the message is accepted; throw to keep the text and show the error. */
  onSend: (message: { prompt: string; images: string[]; profile: Profile; model: string; effort: Effort | ''; fast: boolean }) => Promise<void>;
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
  onCall,
  extra,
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
  const attachments = useAttachments();
  const fileRef = useRef<HTMLInputElement>(null);
  const canSend = (!!prompt.trim() || attachments.ids.length > 0) && !attachments.uploading;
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
    // The buttons beside it change while the agent works, which changes its width.
  }, [prompt, working, attachments.items.length]);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSend || busy) return;
    dictation.stop();
    setBusy(true);
    setError(null);
    try {
      await onSend({ prompt, images: attachments.ids, profile, model, effort, fast });
      writeDraft(draftKey, '');
      setPrompt('');
      attachments.clear();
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

  function attach(files: Iterable<File>) {
    const problem = attachments.add(files);
    if (problem) setError(problem);
  }

  // A pasted screenshot or copied image attaches; pasted text goes in as usual.
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    attach(files);
  }

  function onDrop(e: DragEvent<HTMLFormElement>) {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    attach(e.dataTransfer.files);
  }

  return (
    <form className="composer" onSubmit={submit} onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()} onDrop={onDrop}>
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
      {suggestions && !prompt && !attachments.items.length && (
        <div className="chips">
          {suggestions.map((q) => (
            <button key={q} type="button" className="chip" onClick={() => setPrompt(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
      {attachments.items.length > 0 && (
        <div className="attachments">
          {attachments.items.map((a) => (
            <div key={a.key} className={`attachment ${a.error ? 'failed' : ''}`} title={a.error}>
              <img src={a.url} alt="" />
              {!a.id && !a.error && (
                <span className="attachment-busy">
                  <Spinner size={18} label="Uploading" />
                </span>
              )}
              {a.error && <span className="attachment-error">Didn’t upload</span>}
              <button type="button" className="attachment-remove" onClick={() => attachments.remove(a.key)} aria-label="Remove image">
                <X size={14} strokeWidth={2.6} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className={`composer-field ${working ? 'is-working' : ''}`}>
        <button type="button" className="mic attach" onClick={() => fileRef.current?.click()} aria-label="Attach an image" title="Attach an image">
          <ImagePlus size={20} strokeWidth={2.2} />
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) attach(e.target.files);
            e.target.value = '';
          }}
        />
        <textarea
          onPaste={onPaste}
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
        {onCall && CAN_CALL && !prompt.trim() && !attachments.items.length ? (
          <button
            type="button"
            className="send call-start"
            onClick={() => {
              const blocked = recognitionBlocked();
              if (blocked) return setError(blocked);
              dictation.stop();
              unlockSpeech();
              unlockMic();
              onCall();
            }}
            aria-label="Start a voice call"
            title="Start a voice call"
          >
            <AudioLines size={20} strokeWidth={2.4} />
          </button>
        ) : (
          <button className="send" disabled={!canSend || busy} aria-label={working ? 'Send to the agent' : 'Send'}>
            <ArrowUp size={20} strokeWidth={2.4} />
          </button>
        )}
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
        {extra}
        <UsagePills refreshKey={working} />
      </div>
    </form>
  );
}
