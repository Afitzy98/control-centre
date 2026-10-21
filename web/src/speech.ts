// Speech in and out, in the browser: the Web Speech API's recognition for dictation and calls,
// and speech synthesis to read the agent's replies aloud on a call. No keys and no tokens.

// The Web Speech API isn't in TypeScript's DOM types yet, and Safari only has the prefixed name.
export const SpeechRecognition: (new () => any) | undefined =
  typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

// iPhone browsers other than Safari expose the speech API but can't use it.
export const IOS_OTHER = typeof navigator === 'undefined' ? null : /CriOS|FxiOS|EdgiOS/.exec(navigator.userAgent)?.[0];
const IOS_BROWSER: Record<string, string> = { CriOS: 'Chrome', FxiOS: 'Firefox', EdgiOS: 'Edge' };
export const IS_IOS = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent);

export const CAN_CALL = Boolean(SpeechRecognition) && typeof window !== 'undefined' && 'speechSynthesis' in window;

/** Why speech recognition can't be used here at all, or null if it can. */
export function recognitionBlocked(): string | null {
  if (!IOS_OTHER) return null;
  return `${IOS_BROWSER[IOS_OTHER]} on iPhone can’t use speech recognition. Open this page in Safari, or use the mic key on your keyboard.`;
}

/** What went wrong, in a sentence or two, with what to do about it. */
export function recognitionError(code: string): string | null {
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
      return 'Speech recognition needs a connection to the speech service. Try again.';
    default:
      return 'Speech recognition stopped. Tap the mic to try again.';
  }
}

// --- Speaking --------------------------------------------------------------------------

// macOS and iOS ship joke voices alongside the real ones.
const NOVELTY =
  /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred|Junior|Ralph|Kathy|Grandma|Grandpa|Rocko|Shelley|Flo|Eddy|Reed|Sandy)\b/i;
// Women's voices on Apple devices, Chrome and Edge, preferred when no natural voice is used.
const FEMALE = /\b(Ava|Samantha|Allison|Susan|Zoe|Karen|Moira|Tessa|Serena|Kate|Stephanie|Martha|Catherine|Fiona|Victoria|Nicky|Aria|Jenny|Sonia|Libby|Natasha|Female)\b/i;

/** The most natural voice on this device for the page's language, a woman's where there's a choice. */
export function pickVoice(): SpeechSynthesisVoice | null {
  const lang = navigator.language || 'en-US';
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.replace('_', '-').startsWith(lang.slice(0, 2)) && !NOVELTY.test(v.name));
  let best: SpeechSynthesisVoice | null = null;
  let bestScore = -1;
  for (const v of voices) {
    let score = 0;
    if (v.lang.replace('_', '-') === lang) score += 3;
    if (/premium/i.test(v.name)) score += 6;
    else if (/enhanced|natural|neural/i.test(v.name)) score += 5;
    else if (/google/i.test(v.name)) score += 4;
    if (FEMALE.test(v.name)) score += 2;
    if (v.default) score += 1;
    if (score > bestScore) [best, bestScore] = [v, score];
  }
  return best;
}

/** True when only the basic voices are installed, so a better one is worth suggesting. */
export function onlyBasicVoices(): boolean {
  const v = pickVoice();
  return IS_IOS && !!v && !/premium|enhanced|siri/i.test(v.name);
}

/** The device's own voice, instead of the natural one made on the Mac. */
export const DEVICE_VOICE = 'device';
const VOICE_KEY = 'cc:voice';
export const savedVoice = (): string => localStorage.getItem(VOICE_KEY) || 'af_heart';
export const saveVoice = (id: string): void => localStorage.setItem(VOICE_KEY, id);

// A tenth of a second of silence, to unlock the call's audio element from a tap.
function silence(): string {
  const bytes = new Uint8Array(44 + 1600);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + 1600, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, 1600, true);
  return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
}

// One audio element plays a call's natural voice. Started from the tap that opens the call, iOS
// lets it play again later without one; and as media it still plays with the ringer on silent.
let player: HTMLAudioElement | null = null;

/** Run inside the tap that starts a call: iOS only lets a page make sound once it has from a gesture. */
/** The audio element unlocked by the tap that started the call: a call through the engine plays its stream here. */
export const unlockedPlayer = (): HTMLAudioElement | null => player;

export function unlockSpeech(): void {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  speechSynthesis.speak(u);
  player ??= new Audio();
  player.src = silence();
  player.play().catch(() => {});
}

/** A long line split into sentences, so the first can be said while the rest are being made. */
function sentences(line: string): string[] {
  const parts = line.split(/(?<=[.!?…]["')\]]*)\s+/);
  const out: string[] = [];
  for (const part of parts.map((p) => p.trim()).filter(Boolean)) {
    if (out.length && part.length < 4) out[out.length - 1] += ` ${part}`;
    else out.push(part);
  }
  return out;
}

interface Line {
  text: string;
  /** The natural voice's audio for it, as an object URL; null if it couldn't be made. */
  audio?: Promise<string | null>;
  /** How loud it is, LEVEL_RATE times a second, 0 to 1: what the call's animation follows. */
  levels?: Float32Array;
  cancel?: () => void;
}

const LEVEL_RATE = 60;

/** The loudness of a 16-bit mono WAV over time, from its samples. */
function envelope(wav: ArrayBuffer): Float32Array {
  const view = new DataView(wav);
  const rate = wav.byteLength > 44 ? view.getUint32(24, true) : 24000;
  const samples = new Int16Array(wav, 44, Math.floor((wav.byteLength - 44) / 2));
  const frame = Math.max(1, Math.round(rate / LEVEL_RATE));
  const out = new Float32Array(Math.ceil(samples.length / frame));
  for (let f = 0; f < out.length; f++) {
    let sum = 0;
    const end = Math.min(samples.length, (f + 1) * frame);
    for (let i = f * frame; i < end; i++) sum += (samples[i] / 32768) ** 2;
    // Speech sits well below full scale: lift it so a normal voice fills most of the range.
    out[f] = Math.min(1, Math.sqrt(sum / (end - f * frame)) / 0.16);
  }
  return out;
}

/**
 * On an iPhone, once the mic has been used the page's audio goes to the earpiece, quietly, as on a
 * phone call. Say what's happening, so a reply plays from the loudspeaker and listening still works.
 */
/** The call's mic is recording (mic.ts says so). */
let micOpen = false;
export const setMicOpen = (open: boolean) => void (micOpen = open);

export function setAudioSession(type: 'playback' | 'play-and-record' | 'auto'): void {
  try {
    const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (session && session.type !== type) session.type = type;
  } catch {
    // not supported here
  }
}

/** How long to wait for a sentence from the Mac before saying it in the device's voice instead. */
const SPEECH_TIMEOUT_MS = 20_000;

/**
 * Reads text aloud, a sentence at a time, in order: in a natural voice made on the Mac, or the
 * device's own. Each sentence's audio is asked for as soon as it's queued, so the next is ready
 * when the last ends. `busy` covers what's queued as well as what's being said. While held, new
 * sentences wait (you're talking) and are said once it's released.
 */
export class Speaker {
  private lines: Line[] = [];
  private current: Line | null = null;
  private held: string[] = [];
  private holding = false;
  private wasBusy = false;
  private idleChecks = 0;
  private poll = 0;
  private deviceVoice: SpeechSynthesisVoice | null = null;
  /** A natural voice id, or DEVICE_VOICE. */
  voice = savedVoice();
  /** The natural voice failed this call, so the device's is used. */
  fellBack = false;
  /** Why the phone last failed to play the natural voice, if it did. */
  problem: string | null = null;
  /** Called when `busy` or `fellBack` changes, and with each sentence as it starts. */
  onChange?: () => void;
  onSentence?: (text: string) => void;

  get busy(): boolean {
    return !!this.current || this.lines.length > 0;
  }

  /**
   * How loud the voice is now (0 to 1), or `ago` seconds earlier, for the call's animation. The
   * natural voice's comes from its audio; the device's own voice gives none, so it's made up.
   */
  level(ago = 0): number {
    const line = this.current;
    if (!line) return 0;
    if (line.levels && player && !player.paused) {
      const i = Math.floor((player.currentTime - ago) * LEVEL_RATE);
      return i < 0 ? 0 : (line.levels[Math.min(i, line.levels.length - 1)] ?? 0);
    }
    if (!line.audio && speechSynthesis.speaking) {
      const t = performance.now() / 1000 - ago;
      return 0.5 + 0.3 * Math.sin(t * 11) * Math.sin(t * 3.1);
    }
    return 0;
  }

  private get natural(): boolean {
    return this.voice !== DEVICE_VOICE && !this.fellBack;
  }

  /** Gets ready to speak. iOS also needs `unlockSpeech()` from the tap that started the call. */
  start(): void {
    this.deviceVoice = pickVoice();
    speechSynthesis.onvoiceschanged = () => (this.deviceVoice = pickVoice());
    // iOS sometimes never fires `end`: if nothing is speaking three checks in a row, it's done.
    this.poll = window.setInterval(() => {
      const line = this.current;
      if (!line || line.audio || speechSynthesis.speaking || speechSynthesis.pending) return void (this.idleChecks = 0);
      if (++this.idleChecks >= 3) this.next(line);
    }, 400);
  }

  say(text: string): void {
    const clean = text.trim();
    if (!clean) return;
    if (this.holding) return void this.held.push(clean);
    for (const sentence of sentences(clean)) {
      const line: Line = { text: sentence };
      if (this.natural) this.fetch(line);
      this.lines.push(line);
    }
    this.pump();
  }

  hold(on: boolean): void {
    if (this.holding === on) return;
    this.holding = on;
    if (!on) for (const text of this.held.splice(0)) this.say(text);
  }

  /** Stops talking now and forgets what was waiting. */
  cancel(): void {
    this.held = [];
    for (const line of this.lines.splice(0)) line.cancel?.();
    this.current?.cancel?.();
    this.current = null;
    player?.pause();
    speechSynthesis.cancel();
    this.changed();
  }

  close(): void {
    this.cancel();
    clearInterval(this.poll);
    speechSynthesis.onvoiceschanged = null;
  }

  private fetch(line: Line): void {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SPEECH_TIMEOUT_MS);
    let cancelled = false;
    line.cancel = () => {
      cancelled = true;
      ctrl.abort();
    };
    line.audio = fetch('/api/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: line.text, voice: this.voice }),
      signal: ctrl.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const wav = await res.arrayBuffer();
        line.levels = envelope(wav);
        return URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
      })
      .catch(() => {
        // Not cancelled, so the Mac couldn't make it: use the device's voice for the rest of the call.
        if (!cancelled && !this.fellBack) {
          this.fellBack = true;
          this.onChange?.();
        }
        return null;
      })
      .finally(() => clearTimeout(timer));
  }

  private pump(): void {
    if (this.current) return this.changed();
    const line = this.lines.shift();
    this.current = line ?? null;
    this.changed();
    if (!line) return;
    if (!line.audio) return this.sayOnDevice(line);
    void line.audio.then((url) => {
      if (this.current !== line) return void (url && URL.revokeObjectURL(url));
      if (!url || !player) return this.sayOnDevice(line);
      const done = () => {
        URL.revokeObjectURL(url);
        this.next(line);
      };
      const audio = player;
      const giveUp = (why: string) => {
        URL.revokeObjectURL(url);
        if (this.current !== line) return;
        audio.pause();
        // Whatever stops it will likely stop the next sentence too: use the device's voice from here.
        this.problem = why;
        this.fellBack = true;
        this.onChange?.();
        this.sayOnDevice(line);
      };
      audio.onended = done;
      audio.onerror = () => giveUp('The phone couldn’t play the voice');
      audio.src = url;
      // With the mic open (Whisper calls keep it open so you can talk over the agent) the session
      // has to stay play-and-record; otherwise playback, so the voice uses the loudspeaker.
      if (!micOpen) setAudioSession('playback');
      audio.play().then(
        () => {
          if (this.current !== line) return;
          this.onSentence?.(line.text);
          // Playing but going nowhere: the phone is holding the audio back. Check it keeps moving.
          let last = -1;
          const watch = window.setInterval(() => {
            if (this.current !== line) return clearInterval(watch);
            if (audio.currentTime > last) return void (last = audio.currentTime);
            clearInterval(watch);
            giveUp('The phone held the voice back');
          }, 1500);
        },
        (err: Error) => giveUp(`The phone wouldn’t play the voice (${err.name})`),
      );
    });
  }

  private sayOnDevice(line: Line): void {
    const u = new SpeechSynthesisUtterance(line.text);
    if (this.deviceVoice) {
      u.voice = this.deviceVoice;
      u.lang = this.deviceVoice.lang;
    }
    u.rate = 1.05;
    u.onstart = () => this.current === line && this.onSentence?.(line.text);
    u.onend = u.onerror = () => this.next(line);
    line.audio = undefined;
    this.idleChecks = 0;
    speechSynthesis.speak(u);
  }

  /** The line finished (or was given up on): on to the next, if it's still the one playing. */
  private next(line: Line): void {
    if (this.current !== line) return;
    this.current = null;
    this.pump();
  }

  private changed(): void {
    if (this.wasBusy === this.busy) return;
    this.wasBusy = this.busy;
    this.onChange?.();
  }
}

// --- Turning markdown into speech ----------------------------------------------------------

/**
 * How much of a reply that's still being written can be said now: up to the last finished
 * sentence or line, and never into a code block that hasn't closed.
 */
export function speakableEnd(text: string, from: number): number {
  let end = from;
  const re = /[.!?…](?=\s)|\n/g;
  re.lastIndex = from;
  for (let m = re.exec(text); m; m = re.exec(text)) end = m.index + m[0].length;
  while (end > from && (text.slice(0, end).match(/```/g)?.length ?? 0) % 2 === 1) {
    end = text.lastIndexOf('```', end - 1);
  }
  return Math.max(end, from);
}

/** Markdown as it would be said: no symbols, code left on screen, paths as their file names. */
export function toSpeech(markdown: string): string[] {
  const text = markdown
    .replace(/```(?:chart|vega-lite|vegalite|vega)\s*\n[\s\S]*?(```|$)/gi, '\n(I’ve put a chart in the chat.)\n')
    .replace(/```mermaid\s*\n[\s\S]*?(```|$)/gi, '\n(I’ve put a diagram in the chat.)\n')
    .replace(/```[\s\S]*?(```|$)/g, '\n(There’s code on screen.)\n')
    .replace(/^\s*\|.*\|\s*$/gm, '') // tables don't read aloud
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(?:~|\.{1,2}|[\w.@-]+)?(?:\/[\w.@-]+){2,}\/?|[\w.@-]+\/[\w@-]+\.\w{1,5}\b/g, (path) => path.split('/').filter(Boolean).pop() ?? path)
    .replace(/^\s{0,3}(#{1,6}|[-*+>]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|\*|~~)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/\s+—\s+|\s+–\s+/g, ', ')
    .replace(/[*#|]/g, '');
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
}
