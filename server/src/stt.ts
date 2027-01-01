import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { MACHINE } from './machine.js';

// Speech to text for voice calls, on this computer: Whisper (large-v3-turbo) through whisper.cpp on
// the GPU (Metal on a Mac, Vulkan on Linux), about 0.8 s for a sentence, with punctuation, and far
// fewer misheard words than the phone's own recognizer. `scripts/service.sh voice` installs
// whisper.cpp (Homebrew's on a Mac, built into DATA_DIR/whisper.cpp on Linux) and the model. whisper-server
// runs on a private port next to ours, started when a call begins and stopped after a while
// with no calls. Without it, calls use the browser's speech recognition as before.

// The most accurate model downloaded wins: full large-v3 where the GPU has room for it (Linux
// with a discrete card), else the turbo that `scripts/service.sh voice` fetches.
const MODELS = ['ggml-large-v3.bin', 'ggml-large-v3-turbo.bin', 'ggml-large-v3-turbo-q5_0.bin'].map((m) =>
  path.join(config.dataDir, 'models', 'whisper', m),
);
const model = () => MODELS.find((m) => existsSync(m));
const BINARIES = [
  '/opt/homebrew/bin/whisper-server',
  '/usr/local/bin/whisper-server',
  path.join(config.dataDir, 'whisper.cpp', 'build', 'bin', 'whisper-server'),
  '/usr/bin/whisper-server',
];
const PORT = config.port + 11;
const IDLE_MS = 30 * 60_000;

let server: ChildProcess | null = null;
let up: Promise<void> | null = null;
let idle: NodeJS.Timeout | undefined;

const binary = () => BINARIES.find((b) => existsSync(b));

/** Whether calls can use Whisper here. */
export const sttAvailable = () => !!binary() && !!model();

/** Starts whisper-server if it isn't running; resolves once it answers. */
export function warmStt(): Promise<void> {
  clearTimeout(idle);
  idle = setTimeout(stopStt, IDLE_MS).unref();
  if (up) return up;
  const bin = binary();
  const MODEL = model();
  if (!bin || !MODEL) return Promise.reject(new Error(`Whisper isn’t set up on this ${MACHINE}`));
  // Greedy decoding: as accurate as beam search for short speech, and quicker.
  const child = spawn(bin, ['-m', MODEL, '--host', '127.0.0.1', '--port', String(PORT), '-l', 'en', '-bs', '1', '-bo', '1', '-nt', '-sns'], {
    stdio: 'ignore',
  });
  server = child;
  const started = (up = (async () => {
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) throw new Error('Whisper stopped while starting');
      try {
        await fetch(`http://127.0.0.1:${PORT}/`);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error('Whisper didn’t start');
  })());
  child.on('exit', () => {
    if (server !== child) return;
    server = null;
    up = null;
  });
  started.catch(() => {
    if (server === child) stopStt();
  });
  return started;
}

function stopStt(): void {
  const child = server;
  server = null;
  up = null;
  child?.kill('SIGKILL');
}

process.on('exit', stopStt);

// What Whisper writes for silence or a noise: nothing at all, or a sound in brackets.
const EMPTY = /^[\s.,!?…-]*$|^\s*[[(*].*[\])*]\s*$/;
// And what it makes up from a breath or a cough (a real "thank you" is kept): only taken as
// speech when the clip is long enough.
const FILLER = /^\s*(thanks for watching|you)[.!]?\s*$/i;
const SHORT_BYTES = 16000 * 2 * 2.5; // two and a half seconds of 16 kHz 16-bit audio

/** What was said in a 16 kHz mono WAV, punctuated. Empty if it was only noise. */
export async function transcribe(wav: Buffer): Promise<string> {
  await warmStt();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  const res = await fetch(`http://127.0.0.1:${PORT}/inference`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Whisper answered ${res.status}`);
  const text = String(((await res.json()) as { text?: string }).text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (EMPTY.test(text) || (FILLER.test(text) && wav.length < SHORT_BYTES)) return '';
  return text;
}
