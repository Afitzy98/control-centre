import { AudioLines, Mic, MicOff, PhoneOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Dots, SelectPill, syncAnimations } from './components';
import type { Draft } from './pages/ChatPage';
import {
  DEVICE_VOICE,
  onlyBasicVoices,
  recognitionBlocked,
  recognitionError,
  saveVoice,
  Speaker,
  speakableEnd,
  SpeechRecognition,
  toSpeech,
} from './speech';
import type { Approval } from './transcript';
import type { ChatEvent } from './types';
import { describeTool, shortPath } from './util';

/** How long a pause ends what you're saying and sends it. */
const PAUSE_MS = 1500;
/** A beat after the agent stops talking before listening, so the mic doesn't catch its last word. */
const LISTEN_DELAY_MS = 350;

// A call started on the new chat screen carries on in the chat it creates.
let carried: string | null = null;
/** Hands a running call over to the chat the new chat screen is about to open. */
export function carryCall(chatId: string): void {
  carried = chatId;
}
/** Whether a call was handed to this chat; asking takes it. */
export function takeCall(chatId: string): boolean {
  if (carried !== chatId) return false;
  carried = null;
  return true;
}

const YES = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|allow|approve|fine|go for it|please do|sounds good)\b/i;
const NO = /^(no|nope|don['’]?t|do not|deny|stop|cancel|wait)\b/i;

/** The question the agent asks out loud when it needs your approval. */
function askAloud(approval: Approval, base?: string): string {
  const input = approval.input as Record<string, any>;
  const file = shortPath(input?.file_path ?? '', base).split('/').pop();
  switch (approval.toolName) {
    case 'Bash':
      return `Can I run a command${input?.description ? `, to ${String(input.description).replace(/^\w/, (c) => c.toLowerCase())}` : ''}?`;
    case 'Write':
      return `Can I write ${file || 'a file'}?`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Can I edit ${file || 'a file'}?`;
    case 'WebFetch':
      return 'Can I open a web page?';
    default:
      return `Can I use ${describeTool(approval.toolName, input).verb}?`;
  }
}

export interface PendingApproval {
  runId: string;
  approval: Approval;
}

interface Props {
  events: ChatEvent[];
  drafts: ReadonlyMap<string, Draft>;
  /** The agent is working in this chat. */
  active: boolean;
  pending?: PendingApproval;
  base?: string;
  /** The call came over from the new chat screen: say everything in the chat, from the start. */
  carried?: boolean;
  /** Who you're talking to: the chat's title, or the project's name. */
  title?: string;
  /** Sends what you said. Resolves once it's accepted. */
  onSend: (text: string) => Promise<void>;
  onEnd: () => void;
}

type Phase = 'muted' | 'listening' | 'sending' | 'thinking' | 'speaking' | 'approval';

const PHASE_LABEL: Record<Phase, string> = {
  muted: 'Muted',
  listening: 'Listening',
  sending: 'Sending',
  thinking: 'Working',
  speaking: 'Speaking',
  approval: 'Needs your OK',
};

/**
 * A voice call with the agent, over the whole screen, like a phone call: no transcript, no tool
 * calls, just who's talking and what's being said. It listens until you pause,
 * sends what you said, reads the reply aloud as it's written, then listens again. Tap the circle
 * to send now, or to cut the agent off and talk. Approvals can be answered with a yes or a no.
 */
export function CallBar({ events, drafts, active, pending, base, carried = false, title, onSend, onEnd }: Props) {
  const [muted, setMuted] = useState(false);
  const [listening, setListening] = useState(false);
  // A carried call has just sent its first message: wait for the agent before listening.
  const [sending, setSending] = useState(carried);
  const [speaking, setSpeaking] = useState(false);
  const [heard, setHeard] = useState('');
  const [said, setSaid] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [startedAt] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  const [voiceTip] = useState(onlyBasicVoices);
  const [voices, setVoices] = useState<{ id: string; name: string; accent: string }[] | null>(null);
  const [voice, setVoice] = useState('');
  const [fellBack, setFellBack] = useState(false);

  const speaker = useRef<Speaker>(null as unknown as Speaker);
  speaker.current ??= new Speaker();
  const rec = useRef<any>(null);
  // Talk over the agent while it works: set by tapping the circle, cleared once that's sent.
  const talkNow = useRef(false);
  // Everything up to this event was there before the call; only what comes after is spoken.
  const seen = useRef(carried ? 0 : (events[events.length - 1]?.id ?? 0));
  // The text block being read out as it's written: how much of it has been queued to say. One
  // already being written when the call starts is left unsaid, rather than read from midway.
  const block = useRef<{ key: string | null; spoken: string; skip: boolean }>(
    (() => {
      const draft = carried ? undefined : [...drafts.values()].find((d) => d.kind === 'text');
      return { key: draft?.key ?? null, spoken: '', skip: Boolean(draft) };
    })(),
  );
  const settled = useRef(new Set<string>());
  const latest = useRef({ muted, sending, active, pending, onSend });
  latest.current = { muted, sending, active, pending, onSend };
  const ended = useRef(false);
  // Recognition that ends as soon as it starts, again and again, can't listen here.
  const quickEnds = useRef(0);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Keep the screen on for the call: a locked phone stops listening and speaking.
  useEffect(() => {
    let lock: { release(): Promise<void> } | null = null;
    const request = () => {
      if (document.visibilityState !== 'visible' || ended.current) return;
      (navigator as any).wakeLock?.request('screen').then((l: typeof lock) => (lock = l), () => {});
    };
    request();
    document.addEventListener('visibilitychange', request);
    return () => {
      document.removeEventListener('visibilitychange', request);
      void lock?.release().catch(() => {});
    };
  }, []);

  // The speaker lives as long as the call.
  useEffect(() => {
    const s = speaker.current;
    s.start();
    setVoice(s.voice);
    s.onChange = () => {
      setSpeaking(s.busy);
      setFellBack(s.fellBack);
      // The agent spoke first: a tap to add something that went unused lapses.
      if (s.busy) talkNow.current = false;
      reconcile();
    };
    s.onSentence = setSaid;
    return () => {
      ended.current = true;
      stopListening();
      s.close();
    };
  }, []);

  // The natural voices the Mac can make, loaded now so the first reply isn't kept waiting. A
  // server without them (an older build) leaves the device's voice.
  useEffect(() => {
    api<{ voices: { id: string; name: string; accent: string }[] }>('/voices').then(
      (r) => {
        setVoices(r.voices);
        if (speaker.current.voice !== DEVICE_VOICE && !r.voices.some((v) => v.id === speaker.current.voice)) {
          speaker.current.voice = r.voices[0]?.id ?? DEVICE_VOICE;
          setVoice(speaker.current.voice);
        }
        void api('/voices/warm', { method: 'POST' }).catch(() => {});
      },
      () => {
        setVoices([]);
        speaker.current.voice = DEVICE_VOICE;
        setVoice(DEVICE_VOICE);
      },
    );
  }, []);

  function chooseVoice(id: string) {
    const s = speaker.current;
    s.voice = id;
    s.fellBack = false;
    saveVoice(id);
    setVoice(id);
    setFellBack(false);
    s.cancel();
    s.say(id === DEVICE_VOICE ? 'This is your phone’s voice.' : `Hi, I’m ${voices?.find((v) => v.id === id)?.name ?? 'here'}.`);
  }

  function say(markdown: string) {
    for (const line of toSpeech(markdown)) speaker.current.say(line);
  }

  // Read out what the agent writes after the call started: drafts sentence by sentence, then the
  // rest of each block once it's stored. Approvals are asked aloud; errors are said briefly.
  useEffect(() => {
    for (const e of events) {
      if (e.id <= seen.current) continue;
      seen.current = e.id;
      const b = block.current;
      switch (e.type) {
        case 'text': {
          const full = String(e.data.text ?? '');
          if (!b.skip) {
            if (!b.key) say(full);
            else if (full.startsWith(b.spoken)) say(full.slice(b.spoken.length));
          }
          if (b.key) settled.current.add(b.key);
          block.current = { key: null, spoken: '', skip: false };
          break;
        }
        case 'approval':
          say(`${askAloud(e.data as unknown as Approval, base)} Say yes or no.`);
          break;
        case 'error':
          say(`Something went wrong. ${String(e.data.message ?? '').split(/(?<=[.!?])\s/)[0]}`);
          break;
      }
    }
    for (const draft of drafts.values()) {
      if (draft.kind !== 'text' || settled.current.has(draft.key)) continue;
      if (block.current.key !== draft.key) block.current = { key: draft.key, spoken: '', skip: false };
      const b = block.current;
      if (b.skip) continue;
      const end = speakableEnd(draft.text, b.spoken.length);
      if (end > b.spoken.length) {
        say(draft.text.slice(b.spoken.length, end));
        b.spoken = draft.text.slice(0, end);
      }
    }
  }, [events, drafts]);

  // Once a message is in, wait for the agent to pick it up before listening again.
  useEffect(() => {
    if (!sending) return;
    if (active) return void setSending(false);
    const t = setTimeout(() => setSending(false), 8000);
    return () => clearTimeout(t);
  }, [sending, active]);

  /**
   * Listens when it's your turn: not muted, the agent quiet, and either done, asking, or cut off.
   * From a tap, pass 0 so the mic starts inside the gesture, as Safari may need.
   */
  function reconcile(delay = LISTEN_DELAY_MS) {
    if (ended.current) return;
    const s = latest.current;
    const want = !s.muted && !speaker.current.busy && !s.sending && (!s.active || !!s.pending || talkNow.current);
    if (want && !rec.current) startListening(delay);
    else if (!want && rec.current) stopListening();
  }
  useEffect(() => reconcile());

  function stopListening() {
    const r = rec.current;
    rec.current = null;
    setListening(false);
    setHeard('');
    speaker.current.hold(false);
    if (!r) return;
    r.onresult = r.onerror = r.onend = null;
    try {
      r.abort();
    } catch {
      // already stopped
    }
  }

  function startListening(delay = LISTEN_DELAY_MS) {
    if (!SpeechRecognition) return;
    const blocked = recognitionBlocked();
    if (blocked) return void (setError(blocked), setMuted(true));
    const r = new SpeechRecognition();
    rec.current = r;
    setListening(true);
    r.continuous = true;
    r.interimResults = true;
    r.lang = navigator.language;
    let text = '';
    let pause = 0;
    const began = Date.now();

    const done = () => {
      clearTimeout(pause);
      if (rec.current !== r) return;
      const words = text.trim();
      stopListening();
      if (words) void finish(words);
    };
    r.sendNow = done;
    r.onresult = (e: any) => {
      quickEnds.current = 0;
      text = '';
      for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
      setHeard(text.trim());
      // Anything the agent says while you're talking waits until you've finished.
      if (text.trim()) speaker.current.hold(true);
      clearTimeout(pause);
      pause = window.setTimeout(done, PAUSE_MS);
    };
    r.onerror = (e: any) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return; // onend follows and restarts
      clearTimeout(pause);
      stopListening();
      setMuted(true);
      setError(recognitionError(e.error));
    };
    // Recognition stops by itself after a silence, or a minute: carry on listening.
    r.onend = () => {
      if (rec.current !== r) return;
      if (text.trim()) return done();
      rec.current = null;
      setListening(false);
      // Ending straight away again and again means it can't listen here: stop trying.
      if (Date.now() - began >= 1500) quickEnds.current = 0;
      else if (++quickEnds.current > 3) {
        quickEnds.current = 0;
        latest.current.muted = true;
        return void setMuted(true);
      }
      reconcile();
    };
    const begin = () => {
      if (rec.current !== r) return;
      try {
        r.start();
      } catch {
        stopListening();
        setMuted(true);
        setError('The mic couldn’t start. Tap the circle to try again.');
      }
    };
    if (delay) window.setTimeout(begin, delay);
    else begin();
  }

  async function finish(words: string) {
    setSaid('');
    const asking = latest.current.pending;
    if (asking) {
      const yes = YES.test(words) && words.split(/\s+/).length <= 6;
      const no = NO.test(words);
      if (!yes && !no) return say('Sorry, was that a yes or a no?');
      try {
        await api(`/runs/${asking.runId}/approvals/${asking.approval.approvalId}`, {
          body: { decision: yes ? 'allow' : 'deny', message: no ? words.replace(NO, '').replace(/^[\s,.]+/, '') || undefined : undefined },
        });
      } catch (e) {
        say((e as Error).message);
      }
      return;
    }
    talkNow.current = false;
    setSending(true);
    try {
      await latest.current.onSend(words);
    } catch (e) {
      setSending(false);
      say(`That didn’t send. ${(e as Error).message}`);
    }
  }

  function unmute() {
    setError(null);
    setMuted(false);
    latest.current.muted = false;
    quickEnds.current = 0;
    reconcile(0);
  }

  /** The circle: send now while listening, cut the agent off while it speaks or works. */
  function tapOrb() {
    if (muted) return unmute();
    // Send what's been heard so far, without waiting for the pause.
    if (listening) return void (heard && rec.current?.sendNow());
    talkNow.current = true;
    if (speaker.current.busy) {
      speaker.current.cancel();
      block.current.skip = true;
    }
    reconcile(0);
  }

  function end() {
    ended.current = true;
    stopListening();
    speaker.current.cancel();
    onEnd();
  }

  const phase: Phase = muted
    ? 'muted'
    : sending
      ? 'sending'
      : speaking
        ? 'speaking'
        : listening
          ? pending
            ? 'approval'
            : 'listening'
          : active
            ? 'thinking'
            : 'listening';

  const caption =
    phase === 'listening' || phase === 'approval' || phase === 'sending'
      ? heard || (phase === 'approval' ? 'Say yes or no, or use the buttons.' : phase === 'sending' ? '' : 'Go ahead, I’m listening.')
      : phase === 'speaking'
        ? said
        : phase === 'thinking'
          ? 'Working on it…'
          : 'Your mic is off. Tap the circle to talk.';

  const hint =
    phase === 'listening'
      ? heard
        ? 'Pause to send, or tap the circle'
        : 'Talk when you’re ready'
      : phase === 'speaking'
        ? 'Tap the circle to interrupt'
        : phase === 'thinking'
          ? 'Tap the circle to add something'
          : '';

  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  return (
    <section className={`call is-${phase}`} role="dialog" aria-modal="true" aria-label="Voice call">
      <header className="call-top">
        {title && <p className="call-title one-line">{title}</p>}
        <p className="call-status">
          <span className="call-phase">{PHASE_LABEL[phase]}</span> · <span className="call-clock">{clock}</span>
        </p>
        {voices && voice && (
          <SelectPill
            label="Voice"
            className="call-voice"
            value={voice}
            options={[
              ...voices.map((v) => ({ value: v.id, label: `${v.name} · ${v.accent}` })),
              { value: DEVICE_VOICE, label: 'Phone’s voice' },
            ]}
            onChange={chooseVoice}
          />
        )}
      </header>

      <div className="call-center">
        <button type="button" className="call-orb" ref={syncAnimations} key={phase} onClick={tapOrb} aria-label={hint || PHASE_LABEL[phase]}>
          {phase === 'thinking' || phase === 'sending' ? (
            <Dots />
          ) : phase === 'speaking' ? (
            <span className="call-bars" aria-hidden>
              <i />
              <i />
              <i />
              <i />
            </span>
          ) : phase === 'muted' ? (
            <MicOff size={40} />
          ) : (
            <AudioLines size={40} />
          )}
        </button>
        <p className={`call-caption ${heard && (phase === 'listening' || phase === 'approval' || phase === 'sending') ? 'is-you' : ''}`} aria-live="polite">
          {caption}
        </p>
      </div>

      {error && (
        <div className="composer-note" role="alert">
          <p>{error}</p>
        </div>
      )}
      {pending && <CallApproval key={pending.approval.approvalId} pending={pending} base={base} />}

      <p className="call-hint">
        {fellBack && voice !== DEVICE_VOICE
          ? 'The natural voice isn’t available right now, so this is your phone’s.'
          : hint ||
            (voiceTip && voice === DEVICE_VOICE && phase === 'thinking'
              ? 'For a more natural voice: Settings → Accessibility → Spoken Content → Voices, and download an Enhanced one.'
              : '\u00a0')}
      </p>
      <div className="call-row">
        <button
          type="button"
          className={`call-btn ${muted ? 'on' : ''}`}
          onClick={() => {
            if (muted) return unmute();
            latest.current.muted = true;
            setMuted(true);
          }}
          aria-pressed={muted}
          aria-label={muted ? 'Unmute' : 'Mute'}
        >
          {muted ? <MicOff size={26} /> : <Mic size={26} />}
          <span>{muted ? 'Unmute' : 'Mute'}</span>
        </button>
        <button type="button" className="call-btn end" onClick={end} aria-label="End the call">
          <PhoneOff size={26} />
          <span>End</span>
        </button>
      </div>
    </section>
  );
}

/** The agent's question, in a sentence, with the two answers: a yes or a no works aloud too. */
function CallApproval({ pending, base }: { pending: PendingApproval; base?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function decide(decision: 'allow' | 'deny') {
    setBusy(true);
    setError(null);
    try {
      await api(`/runs/${pending.runId}/approvals/${pending.approval.approvalId}`, { body: { decision } });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <section className="call-approval" aria-label="Approval needed">
      <p className="call-approval-q">{askAloud(pending.approval, base)}</p>
      {error && <p className="error-text">{error}</p>}
      <div className="call-approval-actions">
        <button type="button" className="btn ap-deny" disabled={busy} onClick={() => decide('deny')}>
          No
        </button>
        <button type="button" className="btn ap-allow" disabled={busy} onClick={() => decide('allow')}>
          Yes
        </button>
      </div>
    </section>
  );
}
