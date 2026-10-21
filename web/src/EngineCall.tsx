import { AudioLines, Mic, MicOff, PhoneOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { askAloud, CallApproval, NO, PHASE_LABEL, YES, type CallProps, type Phase } from './Call';
import { Dots, SelectPill, syncAnimations } from './components';
import { EngineCall, type EngineMessage } from './engine';
import { savedVoice, saveVoice, speakableEnd, toSpeech } from './speech';
import type { Approval } from './transcript';
import { UsagePills } from './Usage';

/** How long after your turn the agent can be silent before a short "okay" fills the gap. */
const FILLER_MS = 900;
/** What fills it: short, and never the same twice running. */
const FILLERS = ['Okay.', 'Right.', 'Got it.', 'Mm, okay.', 'Okay, one sec.', 'Right, okay.'];

/**
 * A call through the call engine on the Mac: your voice and the agent's travel over WebRTC, like
 * a real call. The Mac hears you, judges when you've finished (Smart Turn, not a fixed pause),
 * and stops its voice as soon as you talk over it. This screen runs the conversation: it sends
 * what you said to the agent and hands the reply to the Mac to say as it's written.
 */
export function EngineCallScreen({
  events,
  drafts,
  active,
  pending,
  base,
  carried = false,
  title,
  chatId,
  onSend,
  onEnd,
  onFallback,
}: CallProps & { onFallback: (reason: string) => void }) {
  const [connected, setConnected] = useState(false);
  const [muted, setMuted] = useState(false);
  // You're talking (the Mac hears speech), and the agent's voice is playing.
  const [talking, setTalking] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  // A carried call has just sent its first message: wait for the agent before it's your turn.
  const [sending, setSending] = useState(carried);
  const [heard, setHeard] = useState('');
  const [said, setSaid] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [startedAt] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  const [voices, setVoices] = useState<{ id: string; name: string; accent: string }[] | null>(null);
  const [voice, setVoice] = useState(savedVoice);
  const orbRef = useRef<HTMLDivElement>(null);

  const call = useRef<EngineCall | null>(null);
  const latest = useRef({ pending, onSend, talking });
  latest.current = { pending, onSend, talking };
  const ended = useRef(false);
  // Everything up to this event was there before the call; only what comes after is spoken.
  const seen = useRef(carried ? 0 : (events[events.length - 1]?.id ?? 0));
  // The text block being read out as it's written: how much of it has gone to the Mac to say. One
  // already being written when the call starts is left unsaid, rather than read from midway.
  const block = useRef<{ key: string | null; spoken: string; skip: boolean }>(
    (() => {
      const draft = carried ? undefined : [...drafts.values()].find((d) => d.kind === 'text');
      return { key: draft?.key ?? null, spoken: '', skip: Boolean(draft) };
    })(),
  );
  const settled = useRef(new Set<string>());
  // Lines the agent wrote while you were talking: said once you've finished.
  const held = useRef<string[]>([]);
  // Your words so far this turn, and whether the last turn has been sent (so new words start afresh).
  const turnSent = useRef(true);
  // When the agent's voice was last given something to say, and the filler said last.
  const lastSay = useRef(0);
  const lastFiller = useRef('');
  // One "okay" per wait: none again until the agent has said something.
  const fillerTimer = useRef(0);
  const filled = useRef(false);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Keep the screen on for the call.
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

  // Connect to the engine for as long as the call lasts. If it can't, the call carries on the old way.
  useEffect(() => {
    let gone = false;
    type Voice = { id: string; name: string; accent: string };
    api<{ voices: Voice[]; engineVoices?: Voice[] }>('/voices').then(
      (r) => {
        // Kokoro's, then the engine's own (Qwen3-TTS, on trial).
        const all = [...r.voices, ...(r.engineVoices ?? [])];
        setVoices(all);
        if (!all.some((v) => v.id === voice)) setVoice(all[0]?.id ?? 'af_heart');
      },
      () => setVoices([]),
    );
    EngineCall.connect(voice).then(
      (c) => {
        if (gone) return c.close();
        call.current = c;
        c.onMessage = onMessage;
        c.onLost = () => setError('The call’s connection dropped. Hang up and call again.');
      },
      (err: Error) => {
        if (gone) return;
        if (err.name === 'NotAllowedError') {
          setError('The mic is blocked. Allow it for this site in your browser’s settings, then call again.');
          setMuted(true);
          return;
        }
        onFallback(err.message);
      },
    );
    return () => {
      gone = true;
      ended.current = true;
      call.current?.close();
      call.current = null;
    };
  }, []);

  // Tell the server the call is on, so it keeps this chat's agent running between turns.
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

  function onMessage(m: EngineMessage) {
    switch (m.type) {
      case 'ready':
        setConnected(true);
        break;
      case 'user-started':
        setTalking(true);
        latest.current.talking = true;
        break;
      case 'user-stopped':
        setTalking(false);
        latest.current.talking = false;
        // A pause, not necessarily the end of your turn: anything the agent wrote meanwhile can be said.
        if (!latest.current.pending) release();
        break;
      case 'heard':
        setHeard((before) => (turnSent.current ? m.text : `${before} ${m.text}`.trim()));
        turnSent.current = false;
        break;
      case 'turn':
        turnSent.current = true;
        setHeard(m.text);
        void finish(m.text);
        break;
      case 'interrupted':
        // You talked over the agent: the rest of what it was saying is dropped.
        block.current.skip = true;
        held.current = [];
        setSpeaking(false);
        break;
      case 'bot-started':
        setSpeaking(true);
        break;
      case 'bot-stopped':
        setSpeaking(false);
        break;
      case 'saying':
        setSaid(m.text);
        break;
    }
  }

  function release() {
    for (const line of held.current.splice(0)) call.current?.say(line);
  }

  function say(markdown: string) {
    for (const line of toSpeech(markdown)) {
      lastSay.current = Date.now();
      filled.current = false;
      // Wait while you're talking: the agent doesn't talk over you.
      if (latest.current.talking) held.current.push(line);
      else call.current?.say(line);
    }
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

  // Once a message is in, wait for the agent to pick it up.
  useEffect(() => {
    if (!sending) return;
    if (active) return void setSending(false);
    const t = setTimeout(() => setSending(false), 8000);
    return () => clearTimeout(t);
  }, [sending, active]);

  // The circle follows whoever is talking: the agent's voice while it speaks, yours otherwise.
  useEffect(() => {
    const el = orbRef.current;
    const c = call.current;
    const source = !c || muted ? null : speaking ? c.voiceLevel : c.micLevel;
    if (!source || !el) return;
    let frame = 0;
    let smooth = 0;
    const history: number[] = [];
    const tick = () => {
      const level = source();
      smooth += (level - smooth) * (level > smooth ? 0.5 : 0.15);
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
  }, [speaking, muted, connected]);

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
    setSending(true);
    // The agent takes a moment to start: rather than dead air, a short "okay", as a person would.
    const sentAt = Date.now();
    clearTimeout(fillerTimer.current);
    fillerTimer.current = window.setTimeout(() => {
      if (ended.current || filled.current || latest.current.talking || lastSay.current >= sentAt) return;
      const options = FILLERS.filter((f) => f !== lastFiller.current);
      lastFiller.current = options[Math.floor(Math.random() * options.length)];
      filled.current = true;
      call.current?.say(lastFiller.current);
    }, FILLER_MS);
    try {
      await latest.current.onSend(words);
    } catch (e) {
      setSending(false);
      say(`That didn’t send. ${(e as Error).message}`);
    }
  }

  function chooseVoice(id: string) {
    setVoice(id);
    saveVoice(id);
    call.current?.setVoice(id);
    call.current?.stop();
    call.current?.say(`Hi, I’m ${voices?.find((v) => v.id === id)?.name ?? 'here'}.`);
  }

  function setMute(on: boolean) {
    setMuted(on);
    if (call.current) call.current.muted = on;
    if (!on) setError(null);
  }

  /** The circle: cut the agent off while it speaks; unmute when muted. */
  function tapOrb() {
    if (muted) return setMute(false);
    if (speaking) {
      call.current?.stop();
      block.current.skip = true;
      held.current = [];
    }
  }

  function end() {
    ended.current = true;
    call.current?.close();
    onEnd();
  }

  const phase: Phase = muted
    ? 'muted'
    : speaking
      ? 'speaking'
      : talking
        ? 'listening'
        : !connected || sending
          ? 'sending'
          : pending
            ? 'approval'
            : active
              ? 'thinking'
              : 'listening';

  const caption =
    phase === 'listening' || phase === 'approval'
      ? heard && !turnSent.current
        ? heard
        : talking
          ? 'Listening…'
          : phase === 'approval'
            ? 'Say yes or no, or use the buttons.'
            : 'Go ahead, I’m listening.'
      : phase === 'sending'
        ? connected
          ? heard
          : 'Connecting…'
        : phase === 'speaking'
          ? said
          : phase === 'thinking'
            ? 'Working on it…'
            : 'Your mic is off. Tap the circle to talk.';

  const hint =
    phase === 'listening'
      ? talking
        ? 'I’ll answer when you’ve finished'
        : 'Talk when you’re ready'
      : phase === 'speaking'
        ? 'Talk, or tap the circle, to interrupt'
        : phase === 'thinking'
          ? 'Talk any time to add something'
          : '';

  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const bars = phase === 'speaking' || phase === 'listening' || phase === 'approval';

  return (
    <section className={`call is-${phase} ${bars && phase !== 'speaking' ? 'hears-you' : ''}`} role="dialog" aria-modal="true" aria-label="Voice call">
      <header className="call-top">
        {title && <p className="call-title one-line">{title}</p>}
        <p className="call-status">
          <span className="call-phase">{connected ? PHASE_LABEL[phase] : 'Connecting'}</span> · <span className="call-clock">{clock}</span>
        </p>
        {voices && voices.length > 0 && (
          <SelectPill
            label="Voice"
            className="call-voice"
            value={voice}
            options={voices.map((v) => ({ value: v.id, label: `${v.name} · ${v.accent}` }))}
            onChange={chooseVoice}
          />
        )}
        <UsagePills refreshKey={active} />
      </header>

      <div className="call-center">
        <div className="call-orb-wrap" ref={orbRef}>
          <button type="button" className="call-orb" ref={syncAnimations} key={phase} onClick={tapOrb} aria-label={hint || PHASE_LABEL[phase]}>
            {phase === 'thinking' || phase === 'sending' ? (
              <Dots />
            ) : bars ? (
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

      <p className="call-hint">{hint || ' '}</p>
      <div className="call-row">
        <button type="button" className={`call-btn ${muted ? 'on' : ''}`} onClick={() => setMute(!muted)} aria-pressed={muted} aria-label={muted ? 'Unmute' : 'Mute'}>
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
