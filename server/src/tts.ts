import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

// Natural speech for voice calls, made on this Mac: Kokoro, an 82M-parameter text-to-speech model,
// run on the CPU through ONNX. About twice as fast as real time on Apple silicon, so a reply can
// be read sentence by sentence as it's written. The model (~330 MB) is downloaded once into
// DATA_DIR/models. It runs in a worker process (tts-worker.ts), started when a call begins and
// stopped after a while with no calls, so the server neither carries its memory nor its native
// runtime, which crashes the process that loaded it on exit.

/** The voices offered: Kokoro's best-rated women's voices, American and British. */
export const VOICES = [
  { id: 'af_heart', name: 'Heart', accent: 'American' },
  { id: 'af_bella', name: 'Bella', accent: 'American' },
  { id: 'af_nicole', name: 'Nicole', accent: 'American, soft' },
  { id: 'bf_emma', name: 'Emma', accent: 'British' },
  { id: 'bf_isabella', name: 'Isabella', accent: 'British' },
] as const;

const IDLE_MS = 30 * 60_000;
const MAX_CHARS = 600;
// tts-worker.js beside the build, or tts-worker.ts under tsx in development.
const WORKER = fileURLToPath(new URL(`./tts-worker${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));

interface Job {
  id: number;
  text: string;
  voice: string;
  signal?: AbortSignal;
  resolve: (audio: Buffer) => void;
  reject: (err: Error) => void;
}

let worker: ChildProcess | null = null;
let ready = false;
let idle: NodeJS.Timeout | undefined;
let nextId = 1;
// The worker makes one sentence at a time: the rest wait here, where a caller that has gone (it
// interrupted, or hung up) can be skipped before any time is spent on it.
const waiting: Job[] = [];
let working: Job | null = null;

/** Starts the voice model if it isn't running, and keeps it running while calls go on. */
export function warm(): ChildProcess {
  clearTimeout(idle);
  idle = setTimeout(stop, IDLE_MS).unref();
  if (worker) return worker;
  const child = fork(WORKER, [], {
    env: { ...process.env, TTS_CACHE_DIR: config.dataDir },
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  worker = child;
  child.on('message', (m: { ready?: boolean; id?: number; samples?: Float32Array; rate?: number; error?: string }) => {
    if (m.ready) ready = true;
    const job = working;
    if (!job || m.id !== job.id) return;
    working = null;
    if (m.samples && m.rate) job.resolve(wav(m.samples, m.rate));
    else job.reject(new Error(m.error ?? 'No audio'));
    next();
  });
  child.on('exit', (code, signal) => {
    if (worker !== child) return;
    [worker, ready] = [null, false];
    if (code) console.error(`Voice model stopped (${code ?? signal})`);
    for (const job of [...(working ? [working] : []), ...waiting.splice(0)]) job.reject(new Error('The voice model stopped'));
    working = null;
  });
  return child;
}

function next(): void {
  if (working || !worker) return;
  let job = waiting.shift();
  while (job?.signal?.aborted) {
    job.reject(new Error('Cancelled'));
    job = waiting.shift();
  }
  if (!job) return;
  working = job;
  worker.send({ id: job.id, text: job.text, voice: job.voice });
}

export const voiceReady = () => ready;

function stop(): void {
  worker?.kill('SIGKILL');
}

// Don't leave the model running without the server.
process.on('exit', stop);

/** One piece of speech as a 16-bit WAV. Skipped if `signal` aborts while it waits its turn. */
export function synthesize(text: string, voice: string, signal?: AbortSignal): Promise<Buffer> {
  warm();
  return new Promise((resolve, reject) => {
    waiting.push({
      id: nextId++,
      text: text.trim().slice(0, MAX_CHARS),
      voice: VOICES.some((v) => v.id === voice) ? voice : VOICES[0].id,
      signal,
      resolve,
      reject,
    });
    next();
  });
}

/** Float samples to a mono 16-bit PCM WAV: half the size of the float WAV the model gives. */
function wav(samples: Float32Array, rate: number): Buffer {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + samples.length * 2, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), 44 + i * 2);
  }
  return out;
}
