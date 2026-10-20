import { fork, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ROOT, config } from './config.js';

// Natural speech for voice calls, made on this Mac by Kokoro, an 82M-parameter text-to-speech
// model. Two ways to run it, in a process of its own:
//
// - On the GPU with MLX (server/voice/kokoro_mlx.py), when `scripts/service.sh voice` has set up
//   DATA_DIR/voice-venv: about twelve times faster than real time on Apple silicon, so a sentence
//   is ready in a fraction of a second.
// - Otherwise on the CPU through ONNX (tts-worker.ts): about twice real time.
//
// It starts when a call begins and stops after a while with no calls, so the server carries
// neither its memory nor its native runtime (ONNX Runtime crashes the process that loaded it on exit).

/** The voices offered: Kokoro's best-rated women's voices, American and British. */
export const VOICES = [
  { id: 'af_heart', name: 'Heart', accent: 'American' },
  { id: 'af_bella', name: 'Bella', accent: 'American' },
  { id: 'af_nicole', name: 'Nicole', accent: 'American, soft' },
  { id: 'bf_emma', name: 'Emma', accent: 'British' },
  { id: 'bf_isabella', name: 'Isabella', accent: 'British' },
] as const;

/** A touch quicker than Kokoro's own pace, which sounds slow on a call. */
const SPEED = 1.12;
const IDLE_MS = 30 * 60_000;
const MAX_CHARS = 600;
// tts-worker.js beside the build, or tts-worker.ts under tsx in development.
const ONNX_WORKER = fileURLToPath(new URL(`./tts-worker${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));
const MLX_SCRIPT = path.join(APP_ROOT, 'server', 'voice', 'kokoro_mlx.py');
const VENV = path.join(config.dataDir, 'voice-venv');
const VENV_PYTHON = path.join(VENV, 'bin', 'python');

interface Job {
  id: number;
  text: string;
  voice: string;
  signal?: AbortSignal;
  resolve: (audio: Buffer) => void;
  reject: (err: Error) => void;
}

/** A running voice model: takes one job at a time and answers with a WAV, or an error. */
interface Engine {
  kind: 'mlx' | 'onnx';
  child: ChildProcess;
  send(job: Job): void;
}

let engine: Engine | null = null;
let ready = false;
let idle: NodeJS.Timeout | undefined;
let nextId = 1;
// The model makes one sentence at a time: the rest wait here, where a caller that has gone (it
// interrupted, or hung up) can be skipped before any time is spent on it.
const waiting: Job[] = [];
let working: Job | null = null;

/** Which engine a call gets: the GPU one when it's set up. */
export const voiceEngine = (): Engine['kind'] => (existsSync(VENV_PYTHON) ? 'mlx' : 'onnx');

function done(id: number, audio?: Buffer, error?: string): void {
  const job = working;
  if (!job || job.id !== id) return;
  working = null;
  if (audio) job.resolve(audio);
  else job.reject(new Error(error ?? 'No audio'));
  next();
}

function startMlx(): Engine {
  const child = spawn(VENV_PYTHON, [MLX_SCRIPT], {
    env: { ...process.env, HF_HOME: path.join(config.dataDir, 'models', 'hf'), VIRTUAL_ENV: VENV, PATH: `${path.join(VENV, 'bin')}:${process.env.PATH}` },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  // Frames: header length, payload length (uint32 LE), the JSON header, then 16-bit PCM.
  let buffer = Buffer.alloc(0);
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const head = buffer.readUInt32LE(0);
      const body = buffer.readUInt32LE(4);
      if (buffer.length < 8 + head + body) break;
      const header = JSON.parse(buffer.subarray(8, 8 + head).toString()) as { ready?: boolean; id?: number; rate?: number; error?: string };
      const pcm = buffer.subarray(8 + head, 8 + head + body);
      buffer = buffer.subarray(8 + head + body);
      if (header.ready) {
        ready = true;
        next();
      } else if (header.id !== undefined) done(header.id, header.rate ? wavFromPcm(pcm, header.rate) : undefined, header.error);
    }
  });
  return {
    kind: 'mlx',
    child,
    send: (job) => child.stdin!.write(`${JSON.stringify({ id: job.id, text: job.text, voice: job.voice, speed: SPEED })}\n`),
  };
}

function startOnnx(): Engine {
  const child = fork(ONNX_WORKER, [], {
    env: { ...process.env, TTS_CACHE_DIR: config.dataDir, TTS_SPEED: String(SPEED) },
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  child.on('message', (m: { ready?: boolean; id?: number; samples?: Float32Array; rate?: number; error?: string }) => {
    if (m.ready) {
      ready = true;
      return next();
    }
    if (m.id !== undefined) done(m.id, m.samples && m.rate ? wavFromFloat(m.samples, m.rate) : undefined, m.error);
  });
  return { kind: 'onnx', child, send: (job) => child.send({ id: job.id, text: job.text, voice: job.voice }) };
}

/** Starts the voice model if it isn't running, and keeps it running while calls go on. */
export function warm(): void {
  clearTimeout(idle);
  idle = setTimeout(stop, IDLE_MS).unref();
  if (engine) return;
  const started = voiceEngine() === 'mlx' ? startMlx() : startOnnx();
  engine = started;
  started.child.on('exit', (code, signal) => {
    if (engine !== started) return;
    [engine, ready] = [null, false];
    if (code) console.error(`Voice model (${started.kind}) stopped (${code ?? signal})`);
    for (const job of [...(working ? [working] : []), ...waiting.splice(0)]) job.reject(new Error('The voice model stopped'));
    working = null;
  });
}

function next(): void {
  if (working || !engine || !ready) return;
  let job = waiting.shift();
  while (job?.signal?.aborted) {
    job.reject(new Error('Cancelled'));
    job = waiting.shift();
  }
  if (!job) return;
  working = job;
  engine.send(job);
}

export const voiceReady = () => ready;

function stop(): void {
  engine?.child.kill('SIGKILL');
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

/** A 44-byte header for mono 16-bit PCM. */
function wavHeader(bytes: number, rate: number): Buffer {
  const out = Buffer.alloc(44);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + bytes, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(bytes, 40);
  return out;
}

const wavFromPcm = (pcm: Buffer, rate: number) => Buffer.concat([wavHeader(pcm.length, rate), pcm]);

/** Float samples to a mono 16-bit PCM WAV: half the size of the float WAV the model gives. */
function wavFromFloat(samples: Float32Array, rate: number): Buffer {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2);
  }
  return wavFromPcm(pcm, rate);
}
