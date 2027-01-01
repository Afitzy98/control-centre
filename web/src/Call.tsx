import { voiceQuery } from './machines';
import { AudioLines, Mic, MicOff, PhoneOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Dots, SelectPill, syncAnimations } from './components';
import { listen, type Listening } from './mic';
import type { Draft } from './pages/ChatPage';
import {
  DEVICE_VOICE,
  onlyBasicVoices,
  recognitionBlocked,
  recognitionError,
  saveVoice,
  Speaker,
  speakableEnd,
  setAudioSession,
  SpeechRecognition,
  toSpeech,
} from './speech';
import type { Approval } from './transcript';
import type { ChatEvent } from './types';
import { EngineCallScreen } from './EngineCall';
import { UsagePills } from './Usage';
import { describeTool, shortPath } from './util';

/** How long a pause ends what you're saying and sends it. */
const PAUSE_MS = 2000;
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

export const YES = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|allow|approve|fine|go for it|please do|sounds good)\b/i;
export const NO = /^(no|nope|don['’]?t|do not|deny|stop|cancel|wait)\b/i;

/** The question the agent asks out loud when it needs your approval. */
export function askAloud(approval: Approval, base?: string): string {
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
    case 'AskUserQuestion':
      return (input?.questions ?? []).map((q: { question: string }) => q.question).join(' ');
    default:
      return `Can I use ${describeTool(approval.toolName, input).verb}?`;
  }
}

export interface PendingApproval {
  runId: string;
  approval: Approval;
}

export interface CallProps {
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
  /** The chat the call is in, once there is one: the server keeps its agent ready while the call is on. */
  chatId?: string;
  /** The Claude Code login the chat runs on, for the usage pills. */
  account?: string;
  /** Sends what you said. Resolves once it's accepted. */
  /** cutOff: on a call, the sentence the agent's voice was saying when you talked over it. */
  onSend: (text: string, cutOff?: string) => Promise<void>;
  onEnd: () => void;
}

export type Phase = 'muted' | 'listening' | 'sending' | 'thinking' | 'speaking' | 'approval';

export const PHASE_LABEL: Record<Phase, string> = {
  muted: 'Muted',
  listening: 'Listening',
  sending: 'Sending',
  thinking: 'Working',
  speaking: 'Speaking',
  approval: 'Needs your OK',
};

let engineCheck: Promise<boolean> | null = null;
/** Whether calls go through the call engine on the Mac (WebRTC): it's set up there, and the browser can. */
const hasEngine = () =>
  (engineCheck ??= api<{ callEngine?: boolean }>('/voices').then(
    (r) => Boolean(r.callEngine) && typeof RTCPeerConnection !== 'undefined' && !!navigator.mediaDevices?.getUserMedia,
    () => false,
  ));

/**
 * A voice call with the agent, over the whole screen. Through the call engine on the Mac when it's
 * there (EngineCall: WebRTC, real turn taking and interruptions); otherwise, or if that can't
 * connect, the phone listens and plays the replies itself (LegacyCall).
 */
export function CallBar(props: CallProps) {
  const [mode, setMode] = useState<'checking' | 'engine' | 'legacy'>('checking');
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void hasEngine().then((ok) => live && setMode((m) => (m === 'checking' ? (ok ? 'engine' : 'legacy') : m)));
    return () => void (live = false);
  }, []);
  if (mode === 'checking') return <section className="call is-sending" role="dialog" aria-modal="true" aria-label="Voice call" />;
  if (mode === 'engine') {
    return (
      <EngineCallScreen
        {...props}
        onFallback={(reason) => {
          setWhy(reason);
          setMode('legacy');
        }}
      />
    );
  }
  return <LegacyCall {...props} notice={why} />;
}

/**
 * The call without the engine: no transcript, no tool calls, just who's talking and what's being
 * said. It listens until you pause, sends what you said, reads the reply aloud as it's written,
 * then listens again. Tap the circle to send now, or to cut the agent off and talk. Approvals can
 * be answered with a yes or a no.
 */
function LegacyCall({ events, drafts, active, pending, base, carried = false, title, chatId, account, onSend, onEnd, notice }: CallProps & { notice?: string | null }) {
  const [muted, setMuted] = useState(false);
  const [listening, setListening] = useState(false);
  // A carried call has just sent its first message: wait for the agent before listening.
  const [sending, setSending] = useState(carried);
  const [speaking, setSpeaking] = useState(false);
  const [heard, setHeard] = useState('');
  const [said, setSaid] = useState('');
  const [error, setError] = useState<string | null>(notice ? `${notice}. Carrying on with the phone doing the listening.` : null);
  const [startedAt] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  const [voiceTip] = useState(onlyBasicVoices);
  const [voices, setVoices] = useState<{ id: string; name: string; accent: string }[] | null>(null);
  const [voice, setVoice] = useState('');
  const [fellBack, setFellBack] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const orbRef = useRef<HTMLDivElement>(null);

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
  // How your words are heard: Whisper on the Mac when it's set up, else the browser's recognizer.
  // Unknown until the server says, and nothing listens till then.
  const stt = useRef<'whisper' | 'browser' | null>(null);
  const [whisper, setWhisper] = useState(false);
  // With Whisper there are no words until you pause: just whether you've started talking.
  const [talking, setTalking] = useState(false);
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
      setProblem(s.problem);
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
    const useBrowser = () => {
      if (stt.current) return;
      stt.current = 'browser';
      reconcile();
    };
    const fallback = setTimeout(useBrowser, 3000);
    api<{ voices: { id: string; name: string; accent: string }[]; stt?: boolean }>('/voices').then(
      (r) => {
        clearTimeout(fallback);
        if (!stt.current) {
          stt.current = r.stt && 'mediaDevices' in navigator ? 'whisper' : 'browser';
          setWhisper(stt.current === 'whisper');
          reconcile();
        }
        setVoices(r.voices);
        if (speaker.current.voice !== DEVICE_VOICE && !r.voices.some((v) => v.id === speaker.current.voice)) {
          speaker.current.voice = r.voices[0]?.id ?? DEVICE_VOICE;
          setVoice(speaker.current.voice);
        }
        void api(`/voices/warm${voiceQuery()}`, { method: 'POST' }).catch(() => {});
      },
      () => {
        clearTimeout(fallback);
        useBrowser();
        setVoices([]);
        speaker.current.voice = DEVICE_VOICE;
        setVoice(DEVICE_VOICE);
      },
    );
    return () => clearTimeout(fallback);
  }, []);

  // Tell the server the call is on, so it keeps this chat's agent running between turns and the
  // next thing you say starts at once; and that it's over when you hang up or leave.
  useEffect(() => {
    if (!chatId) return;
    const beat = (on: boolean) => api(`/chats/${chatId}/call`, { body: { on } }).catch(() => {});
    void beat(true);
    const t = setInterval(() => beat(true), 20_000);
    const leave = () => navigator.sendBeacon?.(`/api/chats/${chatId}/call`, new Blob([JSON.stringify({ on: false })], { type: 'application/json' }));
    window.addEventListener('pagehide', leave);
    return () => {
      clearInterval(t);
      window.removeEventListener('pagehide', leave);
      void beat(false);
    };
  }, [chatId]);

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

  // The circle follows whoever is talking: the agent's voice while it speaks, yours while it
  // listens (with Whisper, which records the mic itself). It swells with the voice, and the bars
  // inside rise and fall with how loud it is now and a moment ago.
  useEffect(() => {
    const el = orbRef.current;
    const source = speaking ? () => speaker.current.level() : listening && whisper ? () => rec.current?.mic?.level() ?? 0 : null;
    if (!source || !el) return;
    let frame = 0;
    let smooth = 0;
    const history: number[] = [];
    const tick = () => {
      const now = source();
      smooth += (now - smooth) * (now > smooth ? 0.5 : 0.15);
      history.unshift(smooth);
      history.length = Math.min(history.length, 17);
      el.style.setProperty('--level', smooth.toFixed(3));
      for (let i = 1; i <= 4; i++) el.style.setProperty(`--l${i}`, (history[i * 4] ?? 0).toFixed(3));
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(frame);
      for (const v of ['--level', '--l1', '--l2', '--l3', '--l4']) el.style.setProperty(v, '0');
    };
  }, [speaking, listening, whisper]);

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
    if (ended.current || !stt.current) return;
    const s = latest.current;
    // With Whisper the mic stays open through the agent's turn too, so you can talk over it.
    const want =
      stt.current === 'whisper'
        ? !s.muted && !s.sending
        : !s.muted && !speaker.current.busy && !s.sending && (!s.active || !!s.pending || talkNow.current);
    if (want && !rec.current) startListening(delay);
    else if (!want && rec.current) stopListening();
  }
  useEffect(() => reconcile());

  function stopListening() {
    const turn = rec.current;
    rec.current = null;
    setListening(false);
    setHeard('');
    speaker.current.hold(false);
    turn?.mic?.stop();
    setTalking(false);
    const r = turn?.r;
    if (!r) return;
    r.onresult = r.onerror = r.onend = null;
    try {
      r.abort();
    } catch {
      // already stopped
    }
  }


  /** One turn of yours with Whisper: the phone records until you pause, and the Mac transcribes it. */
  function startWhisper(delay: number) {
    const turn: { r: null; mic: Listening | null; sendNow: () => void } = { r: null, mic: null, sendNow: () => {} };
    rec.current = turn;
    setListening(true);
    setHeard('');
    const begin = () => {
      if (rec.current !== turn) return;
      setAudioSession('play-and-record');
      listen({
        // Anything the agent says while you're talking waits until you've finished.
        strict: () => speaker.current.busy,
        onStart: () => {
          if (rec.current !== turn) return;
          // You've started talking over the agent: it stops, as on a phone call.
          if (speaker.current.busy) {
            speaker.current.cancel();
            block.current.skip = true;
          }
          speaker.current.hold(true);
          setTalking(true);
        },
        onTurn: async ({ wav }) => {
          if (rec.current !== turn) return;
          stopListening();
          latest.current.sending = true;
          setSending(true);
          let words = '';
          try {
            const res = await fetch(`/api/transcribe${voiceQuery()}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error ?? `Transcribing failed (${res.status})`);
            words = String(data.text ?? '').trim();
          } catch (err) {
            // The Mac couldn't transcribe: carry on with the phone's own recognizer.
            stt.current = 'browser';
            setWhisper(false);
            setError(`${(err as Error).message}. Using the phone’s speech recognition instead.`);
          }
          latest.current.sending = false;
          setSending(false);
          if (ended.current) return;
          if (!words) return reconcile(0);
          setHeard(words);
          void finish(words);
        },
      }).then(
        (mic) => {
          if (rec.current !== turn) return mic.stop();
          turn.mic = mic;
          turn.sendNow = mic.sendNow;
        },
        (err: Error) => {
          if (rec.current !== turn) return;
          rec.current = null;
          setListening(false);
          if (err.name === 'NotAllowedError') {
            setMuted(true);
            latest.current.muted = true;
            return setError(recognitionError('not-allowed'));
          }
          stt.current = 'browser';
          setWhisper(false);
          reconcile(0);
        },
      );
    };
    if (delay) window.setTimeout(begin, delay);
    else begin();
  }

  function startListening(delay = LISTEN_DELAY_MS) {
    if (stt.current === 'whisper') return startWhisper(delay);
    const Recognition = SpeechRecognition;
    if (!Recognition) return;
    const blocked = recognitionBlocked();
    if (blocked) return void (setError(blocked), setMuted(true));
    // One turn of yours, which may span several recognizers: Safari's stops by itself after a
    // breath or a minute, and a new one carries on. Only a pause (or a tap) ends the turn.
    const turn: { r: any; sendNow: () => void } = { r: null, sendNow: () => {} };
    rec.current = turn;
    setListening(true);
    let before = ''; // what earlier recognizers in this turn heard
    let current = ''; // what this one has heard
    let pause = 0;
    const heardSoFar = () => [before, current].filter(Boolean).join(' ').trim();

    const done = () => {
      clearTimeout(pause);
      if (rec.current !== turn) return;
      const words = heardSoFar();
      stopListening();
      if (words) void finish(words);
    };
    turn.sendNow = done;

    const listen = (wait: number) => {
      const r = new Recognition();
      turn.r = r;
      r.continuous = true;
      r.interimResults = true;
      r.lang = navigator.language;
      const began = Date.now();
      r.onresult = (e: any) => {
        quickEnds.current = 0;
        // Safari sometimes repeats what it already heard at the start of the next result.
        let text = '';
        for (let i = 0; i < e.results.length; i++) {
          const part = String(e.results[i][0].transcript).trim();
          if (!part) continue;
          text = text && part.toLowerCase().startsWith(text.toLowerCase()) ? part : text ? `${text} ${part}` : part;
        }
        current = text;
        const all = heardSoFar();
        setHeard(all);
        // Anything the agent says while you're talking waits until you've finished.
        if (all) speaker.current.hold(true);
        clearTimeout(pause);
        pause = window.setTimeout(done, PAUSE_MS);
      };
      r.onerror = (e: any) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return; // onend follows and carries on
        clearTimeout(pause);
        stopListening();
        setMuted(true);
        setError(recognitionError(e.error));
      };
      r.onend = () => {
        if (rec.current !== turn || turn.r !== r) return;
        before = heardSoFar();
        current = '';
        // Ending straight away again and again, with nothing heard, means it can't listen here.
        if (Date.now() - began >= 1500 || before) quickEnds.current = 0;
        else if (++quickEnds.current > 3) {
          quickEnds.current = 0;
          stopListening();
          latest.current.muted = true;
          return void setMuted(true);
        }
        listen(0);
      };
      const begin = () => {
        if (rec.current !== turn || turn.r !== r) return;
        setAudioSession('play-and-record');
        try {
          r.start();
        } catch {
          stopListening();
          setMuted(true);
          setError('The mic couldn’t start. Tap the circle to try again.');
        }
      };
      if (wait) window.setTimeout(begin, wait);
      else begin();
    };
    listen(delay);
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
    if (listening) return void ((heard || rec.current?.mic?.speaking()) && rec.current?.sendNow());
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
            : // The mic stays open while the agent works: it's still working until you start talking.
              active && !talking
              ? 'thinking'
              : 'listening'
          : active
            ? 'thinking'
            : 'listening';

  const caption =
    phase === 'listening' || phase === 'approval' || phase === 'sending'
      ? heard || (phase === 'approval' ? 'Say yes or no, or use the buttons.' : phase === 'sending' ? '' : talking ? 'Listening…' : 'Go ahead, I’m listening.')
      : phase === 'speaking'
        ? said
        : phase === 'thinking'
          ? 'Working on it…'
          : 'Your mic is off. Tap the circle to talk.';

  const hint =
    phase === 'listening'
      ? heard || talking
        ? 'Pause when you’re done, or tap the circle'
        : 'Talk when you’re ready'
      : phase === 'speaking'
        ? 'Tap the circle to interrupt'
        : phase === 'thinking'
          ? whisper
            ? 'Talk any time to add something'
            : 'Tap the circle to add something'
          : '';

  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  return (
    <section className={`call is-${phase} ${whisper && listening && (phase === 'listening' || phase === 'approval') ? 'hears-you' : ''}`} role="dialog" aria-modal="true" aria-label="Voice call">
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
        {/* How much of the subscription is left: refreshed as each of the agent's turns ends. */}
        <UsagePills refreshKey={active} account={account} />
      </header>

      <div className="call-center">
        <div className="call-orb-wrap" ref={orbRef}>
          <button type="button" className="call-orb" ref={syncAnimations} key={phase} onClick={tapOrb} aria-label={hint || PHASE_LABEL[phase]}>
            {phase === 'thinking' || phase === 'sending' ? (
              <Dots />
            ) : phase === 'speaking' || (whisper && listening && (phase === 'listening' || phase === 'approval')) ? (
              // The middle bar is the voice now; the outer ones follow a beat behind.
              <span className="call-bars" aria-hidden>
                <i style={{ ['--b' as string]: 'var(--l3)' }} />
                <i style={{ ['--b' as string]: 'var(--l1)' }} />
                <i style={{ ['--b' as string]: 'var(--level)' }} />
                <i style={{ ['--b' as string]: 'var(--l2)' }} />
                <i style={{ ['--b' as string]: 'var(--l4)' }} />
              </span>
            ) : phase === 'muted' ? (
              <MicOff size={40} />
            ) : (
              <AudioLines size={40} />
            )}
          </button>
        </div>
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
        {problem && voice !== DEVICE_VOICE
          ? `${problem}, so this is your phone’s voice.`
          : fellBack && voice !== DEVICE_VOICE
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
export function CallApproval({ pending, base }: { pending: PendingApproval; base?: string }) {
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
