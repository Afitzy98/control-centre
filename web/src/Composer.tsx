import { voiceQuery } from './machines';
import { ArrowUp, AudioLines, Camera, FileText, Mic, Paperclip, ShieldCheck, Square, X, Zap } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { api } from './api';
import { sizeText, useAttachments } from './attachments';
import { SelectPill, Spinner, syncAnimations } from './components';
import type { Effort } from './models';
import { openLightbox } from './Lightbox';
import { ModelPicker } from './ModelPicker';
import { MachinePicker } from './MachinePicker';
import type { Profile } from './types';
import { UsagePills } from './Usage';
import { listen, unlockMic, type Listening } from './mic';
import { CAN_CALL, recognitionBlocked, recognitionError, SpeechRecognition, unlockSpeech } from './speech';
import { PROFILE_LABEL, PROFILES } from './util';

/** A physical keyboard (a Mac, not a phone): Enter sends there, and adds a line on a phone. */
const hasKeyboard = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/** Whether the Mac can transcribe with Whisper: asked once, then shared. */
let whisperReady: Promise<boolean> | null = null;
const checkWhisper = () =>
  (whisperReady ??= api<{ stt?: boolean }>('/voices').then(
    (r) => Boolean(r.stt) && !!navigator.mediaDevices?.getUserMedia,
    () => false,
  ));

/** Adds dictated words after what's in the box, with a space between. */
const join = (text: string, heard: string) => (text && !/\s$/.test(text) ? `${text} ${heard}` : text + heard);

/** How often a live preview of what you're saying can be asked for, and how much new speech it needs. */
const PREVIEW_EVERY_MS = 250;
const PREVIEW_STEP_MS = 600;

/**
 * Dictation into a text field. With Whisper on the Mac (as calls use), the phone records and each
 * stretch of speech, ended by a pause, is transcribed there and added to the box; tapping the mic
 * again sends what's left. While you talk, the stretch so far is transcribed about once a second
 * for a live preview, which the final words replace. Without Whisper, the browser's recognizer
 * writes live as you talk.
 */
function useDictation(text: string, setText: Dispatch<SetStateAction<string>>) {
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [whisper, setWhisper] = useState(false);
  const recRef = useRef<any>(null);
  const mic = useRef<Listening | null>(null);
  // Each dictation's number: results from one that's been dropped are ignored.
  const session = useRef(0);
  const keepGoing = useRef(false);
  // Each stretch of speech is numbered: the preview shows the latest one until its final words land.
  const stretch = useRef(0);
  const finished = useRef(new Set<number>());
  const finals = useRef(0);
  const [preview, setPreview] = useState<{ stretch: number; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    void checkWhisper().then((ok) => live && setWhisper(ok));
    return () => void (live = false);
  }, []);

  // Fully stop: drop late results (so a sent message doesn't come back into the cleared box),
  // abort, and turn the mic off, so it never shows "Listening" beside an error.
  const stop = useCallback(() => {
    session.current++;
    keepGoing.current = false;
    mic.current?.stop();
    mic.current = null;
    setTranscribing(0);
    finals.current = 0;
    setPreview(null);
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

  const toText = async (wav: Blob) => {
    const res = await fetch(`/api/transcribe${voiceQuery()}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
    return String(data.text ?? '').trim();
  };

  async function transcribe(wav: Blob, id: number, part: number) {
    setTranscribing((n) => n + 1);
    finals.current++;
    try {
      const heard = await toText(wav);
      if (session.current !== id) return;
      finished.current.add(part);
      if (heard) setText((current) => join(current, heard));
      setPreview((p) => (p?.stretch === part ? null : p));
    } catch (e) {
      if (session.current !== id) return;
      stop();
      // The Mac couldn't do it: the phone's own recognizer from now on.
      whisperReady = Promise.resolve(false);
      setWhisper(false);
      setError(`Couldn’t transcribe that: ${(e as Error).message}. Dictation uses the phone’s recognizer now.`);
    } finally {
      if (session.current === id) {
        finals.current = Math.max(0, finals.current - 1);
        setTranscribing((n) => Math.max(0, n - 1));
      }
    }
  }

  // While Whisper dictation listens: preview the stretch being spoken, one request at a time, and
  // never ahead of final words still on their way (the Mac does one at a time).
  useEffect(() => {
    if (!listening || !whisper) return;
    const id = session.current;
    let busy = false;
    let lastMs = 0;
    let lastPart = 0;
    const timer = setInterval(async () => {
      const m = mic.current;
      const part = stretch.current;
      if (busy || finals.current > 0 || !m || finished.current.has(part)) return;
      if (part !== lastPart) [lastPart, lastMs] = [part, 0];
      const snap = m.snapshot();
      if (!snap || snap.ms - lastMs < PREVIEW_STEP_MS) return;
      busy = true;
      lastMs = snap.ms;
      try {
        const heard = await toText(snap.wav);
        if (session.current === id && heard && !finished.current.has(part)) setPreview({ stretch: part, text: heard });
      } catch {
        // only a preview: the final words will say if something's wrong
      } finally {
        busy = false;
      }
    }, PREVIEW_EVERY_MS);
    return () => clearInterval(timer);
  }, [listening, whisper]);

  /** Records until you pause, sends that to Whisper, and listens again, until you tap the mic. */
  function startWhisper() {
    stop();
    setError(null);
    const id = session.current;
    keepGoing.current = true;
    unlockMic();
    void api(`/transcribe/warm${voiceQuery()}`, { method: 'POST' }).catch(() => {});
    setListening(true);
    const next = async () => {
      const part = ++stretch.current;
      try {
        const m = await listen({
          onTurn: (turn) => {
            void transcribe(turn.wav, id, part);
            if (keepGoing.current && session.current === id) void next();
          },
        });
        if (session.current !== id || !keepGoing.current) return m.stop();
        mic.current = m;
      } catch {
        if (session.current !== id) return;
        stop();
        setError('The microphone isn’t available. Allow it for this site in the browser’s settings.');
      }
    };
    void next();
  }

  /** Tapped the mic while recording: send what's been said so far, then stop listening. */
  function finishWhisper() {
    keepGoing.current = false;
    const m = mic.current;
    mic.current = null;
    m?.sendNow();
    m?.stop();
    setListening(false);
  }

  function startBrowser() {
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
      if (heard) setText(join(base, heard));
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

  return {
    supported: whisper || Boolean(SpeechRecognition),
    listening,
    /** Words recorded and on their way back from the Mac. */
    transcribing: transcribing > 0,
    /** What you're saying now, as heard so far: shown until its final words land in the box. */
    preview: preview?.text ?? null,
    error,
    start: whisper ? startWhisper : startBrowser,
    /** The mic button while listening: Whisper sends what's been said; the browser's recognizer just stops. */
    finish: whisper ? finishWhisper : stop,
    stop,
    dismiss: () => setError(null),
  };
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
  placeholder: string;
  autoFocus?: boolean;
  /** The agent is busy: you can type ahead, and Send becomes Stop. */
  working?: boolean;
  onStop?: () => Promise<unknown>;
  /** Starters shown while the box is empty; tapping one fills it in. */
  suggestions?: string[];
  /** Starts a voice call; offered in Send's place while the box is empty. */
  onCall?: () => void;
  /** The Claude Code login the chat runs on, for the usage pills. */
  account?: string;
  /** Shown beside the usage pills: the chat's context meter. */
  extra?: ReactNode;
  /** The machine the agent runs on, picked beside the model once there's more than one; throw to show the error. */
  machine?: string;
  onMachine?: (machine: string) => Promise<void> | void;
  /** Said under the options while a move to another machine waits for the agent to finish. */
  machineNote?: string;
  /** Resolves once the message is accepted; throw to keep the text and show the error. */
  onSend: (message: { prompt: string; images: string[]; profile: Profile; model: string; effort: Effort | '' }) => Promise<void>;
}

/** The message box for new chats and follow-ups: text, dictation, send or stop, then permissions, model and usage. */
export function Composer({
  draftKey,
  profile: initialProfile,
  model: initialModel,
  effort: initialEffort,
  placeholder,
  autoFocus,
  working = false,
  account,
  onStop,
  suggestions,
  onCall,
  extra,
  machine,
  onMachine,
  machineNote,
  onSend,
}: Props) {
  const [prompt, setPrompt] = useState(() => readDraft(draftKey));
  const [profile, setProfile] = useState<Profile>(initialProfile);
  const [model, setModel] = useState(initialModel ?? '');
  const [effort, setEffort] = useState<Effort | ''>(initialEffort ?? '');
  const [keyboard] = useState(hasKeyboard);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const dictation = useDictation(prompt, setPrompt);
  const attachments = useAttachments();
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  // Not while dictated words are still on their way back: they'd miss the message.
  const canSend = (!!prompt.trim() || attachments.ids.length > 0) && !attachments.uploading && !dictation.transcribing;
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
      await onSend({ prompt, images: attachments.ids, profile, model, effort });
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
    : dictation.transcribing
      ? 'Writing down what you said…'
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

  // A pasted screenshot or copied file attaches; pasted text goes in as usual.
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...e.clipboardData.files];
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
      {dictation.preview && (
        <p className="dictation-live" aria-live="polite">
          <span className="dictation-label">Hearing</span>
          {dictation.preview}
        </p>
      )}
      {suggestions && !prompt && !attachments.items.length && !dictation.listening && !dictation.preview && (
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
            <div key={a.key} className={`attachment ${a.file ? 'is-file' : ''} ${a.error ? 'failed' : ''}`} title={a.error ?? a.file?.name}>
              {a.file ? (
                <span className="attachment-file">
                  <FileText size={18} strokeWidth={2.2} aria-hidden />
                  <span className="attachment-name">{a.file.name}</span>
                  <span className="attachment-size">{sizeText(a.file.size)}</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="attachment-open"
                  onClick={() => openLightbox({ kind: 'image', src: a.url!, alt: 'Attached image' })}
                  aria-label="Show this image full size"
                  title="Show full size"
                >
                  <img src={a.url} alt="" />
                </button>
              )}
              {!a.id && !a.error && (
                <span className="attachment-busy">
                  <Spinner size={18} label="Uploading" />
                </span>
              )}
              {a.error && <span className="attachment-error">Didn’t upload</span>}
              <button type="button" className="attachment-remove" onClick={() => attachments.remove(a.key)} aria-label={a.file ? `Remove ${a.file.name}` : 'Remove image'}>
                <X size={14} strokeWidth={2.6} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className={`composer-field ${working ? 'is-working' : ''}`}>
        <button type="button" className="mic attach" onClick={() => fileRef.current?.click()} aria-label="Attach images or files" title="Attach images or files">
          <Paperclip size={20} strokeWidth={2.2} />
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) attach(e.target.files);
            e.target.value = '';
          }}
        />
        {/* On a phone, open the camera straight away: the photo attaches without a trip to the gallery. */}
        {!keyboard && (
          <>
            <button type="button" className="mic attach" onClick={() => cameraRef.current?.click()} aria-label="Take a photo" title="Take a photo">
              <Camera size={20} strokeWidth={2.2} />
            </button>
            <input
              ref={cameraRef}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              onChange={(e) => {
                if (e.target.files) attach(e.target.files);
                e.target.value = '';
              }}
            />
          </>
        )}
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
            onClick={dictation.listening ? dictation.finish : dictation.start}
            aria-label={dictation.listening ? 'Stop dictation' : dictation.transcribing ? 'Writing down what you said' : 'Start dictation'}
            aria-pressed={dictation.listening}
          >
            {dictation.transcribing && !dictation.listening ? <Spinner size={18} /> : <Mic size={20} strokeWidth={2.2} />}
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
          onChange={(next) => {
            setModel(next.model);
            setEffort(next.effort);
          }}
        />
        {machine !== undefined && onMachine && (
          <MachinePicker
            machine={machine}
            working={working}
            onChange={(next) => {
              setError(null);
              Promise.resolve(onMachine(next)).catch((err) => setError((err as Error).message));
            }}
          />
        )}
        {extra}
        <UsagePills refreshKey={working} account={account} />
      </div>
      {machineNote && <p className="composer-aside">{machineNote}</p>}
    </form>
  );
}
