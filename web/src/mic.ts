// The microphone on a call, when the Mac can transcribe (Whisper): the phone records, notices
// when you start and stop talking, and sends each turn as a 16 kHz WAV. It also measures how loud
// you are, for the call's circle. It stays open while the agent talks, so you can interrupt.
// Without Whisper, calls use the browser's recognizer instead.

import { setMicOpen } from './speech';

const RATE = 16000;
/** A pause this long after speech ends your turn. */
const END_SILENCE_MS = 1600;
/** Speech this long (and loud enough) starts a turn; shorter is a click or a bump. */
const START_MS = 120;
/** Kept from just before speech was noticed, so the first syllable isn't clipped. */
const PREROLL_MS = 300;
/** Whisper hears 30 seconds at a time: a turn this long is sent as it is. */
const MAX_MS = 28_000;

let context: AudioContext | null = null;

/** Run inside the tap that starts a call: iOS only lets a page use audio once it has from a gesture. */
export function unlockMic(): void {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  context ??= new Ctx();
  void context.resume().catch(() => {});
}

/** The audio context unlocked by the tap that started the call (see unlockMic). */
export const unlockedContext = (): AudioContext | null => context;

export interface Turn {
  /** What was recorded, as a 16 kHz mono WAV. */
  wav: Blob;
  ms: number;
}

export interface Listening {
  /** How loud you are now, 0 to 1. */
  level(): number;
  /** You've started talking (and not yet stopped). */
  speaking(): boolean;
  /** End the turn now and send what's been heard, if anything. */
  sendNow(): void;
  /** What's been heard of this turn so far, as a WAV, for a live preview; null before speech starts. */
  snapshot(): Turn | null;
  /** Stop listening, dropping anything not yet sent, and let the mic go. */
  stop(): void;
}

/**
 * Listens for one turn: from when you start talking until you pause. Calls `onStart` when speech
 * begins and `onTurn` with the recording when you pause. The mic is released when it stops, so
 * the agent's voice plays from the loudspeaker rather than the earpiece.
 */
export async function listen({
  onStart,
  onTurn,
  strict,
}: {
  onStart?: () => void;
  onTurn: (turn: Turn) => void;
  /** The agent is talking: only clear, sustained speech counts, not its own voice leaking back in. */
  strict?: () => boolean;
}): Promise<Listening> {
  unlockMic();
  const ctx = context!;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  setMicOpen(true);
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is old but works everywhere, iOS included, with no extra file to load.
  const node = ctx.createScriptProcessor(2048, 1, 1);
  const frameMs = (2048 / ctx.sampleRate) * 1000;
  const step = ctx.sampleRate / RATE;

  const chunks: Float32Array[] = [];
  let preroll: Float32Array[] = [];
  let started = false;
  let loudMs = 0;
  let quietMs = 0;
  let totalMs = 0;
  let level = 0;
  // The room's background level, followed slowly, so speech is judged against it.
  let floor = 0.004;
  let stopped = false;

  const finish = () => {
    if (stopped) return;
    const recorded = chunks.splice(0);
    stop();
    if (started && recorded.length) onTurn({ wav: toWav(recorded), ms: totalMs });
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    setMicOpen(false);
    node.onaudioprocess = null;
    try {
      source.disconnect();
      node.disconnect();
    } catch {
      // already disconnected
    }
    for (const track of stream.getTracks()) track.stop();
  }

  node.onaudioprocess = (e) => {
    if (stopped) return;
    const input = e.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
    const rms = Math.sqrt(sum / input.length);
    level = Math.min(1, rms / 0.08);
    if (!started) floor = floor * 0.95 + Math.min(rms, 0.05) * 0.05;
    const loud = rms > Math.max(strict?.() && !started ? 0.022 : 0.012, floor * 3);

    // Down to 16 kHz by averaging: plenty for speech, and a third of the upload.
    const out = new Float32Array(Math.floor(input.length / step));
    for (let i = 0; i < out.length; i++) {
      const from = Math.floor(i * step);
      const to = Math.min(input.length, Math.floor((i + 1) * step));
      let s = 0;
      for (let j = from; j < to; j++) s += input[j];
      out[i] = s / Math.max(1, to - from);
    }

    if (!started) {
      preroll.push(out);
      while (preroll.length * frameMs > PREROLL_MS) preroll.shift();
      loudMs = loud ? loudMs + frameMs : 0;
      if (loudMs >= (strict?.() ? START_MS * 2 : START_MS)) {
        started = true;
        chunks.push(...preroll);
        preroll = [];
        onStart?.();
      }
      return;
    }
    chunks.push(out);
    totalMs += frameMs;
    quietMs = loud ? 0 : quietMs + frameMs;
    if (quietMs >= END_SILENCE_MS || totalMs >= MAX_MS) finish();
  };
  source.connect(node);
  node.connect(ctx.destination);

  return {
    level: () => (stopped ? 0 : level),
    speaking: () => started && !stopped,
    sendNow: finish,
    snapshot: () => (started && !stopped && chunks.length ? { wav: toWav(chunks), ms: totalMs } : null),
    stop,
  };
}

/** 16 kHz float samples to a 16-bit mono WAV. */
function toWav(chunks: Float32Array[]): Blob {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const view = new DataView(new ArrayBuffer(44 + length * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, length * 2, true);
  let at = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++, at += 2) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(at, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
  }
  return new Blob([view.buffer], { type: 'audio/wav' });
}
