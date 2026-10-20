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

/** The most natural voice on this device for the page's language. */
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
    if (/siri/i.test(v.name)) score += 2;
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

/**
 * Reads text aloud, a sentence at a time, in order. `busy` covers what's queued as well as what's
 * being said. While held, new sentences wait (you're talking) and are said once it's released.
 */
export class Speaker {
  private queued = 0;
  private held: string[] = [];
  private holding = false;
  private idleChecks = 0;
  private poll = 0;
  private voice: SpeechSynthesisVoice | null = null;
  /** Called when `busy` changes, and with each sentence as it starts. */
  onChange?: () => void;
  onSentence?: (text: string) => void;

  get busy(): boolean {
    return this.queued > 0;
  }

  /** Gets ready to speak. iOS also needs `unlockSpeech()` from the tap that started the call. */
  start(): void {
    this.voice = pickVoice();
    speechSynthesis.onvoiceschanged = () => (this.voice = pickVoice());
    // iOS sometimes never fires `end`: if nothing is speaking three checks in a row, the queue is done.
    this.poll = window.setInterval(() => {
      if (!this.queued || speechSynthesis.speaking || speechSynthesis.pending) return void (this.idleChecks = 0);
      if (++this.idleChecks >= 3) this.settle(0);
    }, 400);
  }

  say(text: string): void {
    const clean = text.trim();
    if (!clean) return;
    if (this.holding) return void this.held.push(clean);
    const u = new SpeechSynthesisUtterance(clean);
    if (this.voice) {
      u.voice = this.voice;
      u.lang = this.voice.lang;
    }
    u.rate = 1.05;
    u.onstart = () => this.onSentence?.(clean);
    u.onend = u.onerror = () => this.settle(this.queued - 1);
    this.settle(this.queued + 1);
    speechSynthesis.speak(u);
  }

  hold(on: boolean): void {
    if (this.holding === on) return;
    this.holding = on;
    if (!on) for (const text of this.held.splice(0)) this.say(text);
  }

  /** Stops talking now and forgets what was waiting. */
  cancel(): void {
    this.held = [];
    speechSynthesis.cancel();
    this.settle(0);
  }

  close(): void {
    this.cancel();
    clearInterval(this.poll);
    speechSynthesis.onvoiceschanged = null;
  }

  private settle(count: number): void {
    const was = this.busy;
    this.queued = Math.max(0, count);
    this.idleChecks = 0;
    if (was !== this.busy) this.onChange?.();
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

/** Run inside the tap that starts a call: iOS only lets a page speak once it has spoken from a gesture. */
export function unlockSpeech(): void {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  speechSynthesis.speak(u);
}
