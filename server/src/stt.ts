import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { MACHINE } from './machine.js';
import { getMachine, LOCAL, MACHINES, sshForward } from './machines.js';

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

// One whisper-server per machine: this computer's, and another's (MACHINES) started there over SSH
// with its port forwarded here, so a chat running on a laptop is heard on the laptop's GPU too.
interface Server {
  child: ChildProcess;
  up: Promise<void>;
  idle?: NodeJS.Timeout;
}
const servers = new Map<string, Server>();

const binary = () => BINARIES.find((b) => existsSync(b));

/** Whether calls can use Whisper here. */
export const sttAvailable = () => !!binary() && !!model();

// On another machine: its DATA_DIR-built whisper.cpp and the most accurate model there, run until
// the connection closes (stdin ends), so stopping the ssh stops the server too.
const REMOTE_PORT = PORT + 2;
const remoteScript = () =>
  [
    'd=$HOME/.control-centre; b=$d/whisper.cpp/build/bin/whisper-server; m=',
    'for f in ggml-large-v3.bin ggml-large-v3-turbo.bin ggml-large-v3-turbo-q5_0.bin; do [ -f "$d/models/whisper/$f" ] && { m=$d/models/whisper/$f; break; }; done',
    '[ -x "$b" ] && [ -n "$m" ] || { echo "Whisper isn’t set up there" >&2; exit 3; }',
    // A laptop's Vulkan lists its built-in graphics first (~18x slower here): use the NVIDIA card if there is one.
    'command -v nvidia-smi >/dev/null && export VK_LOADER_DRIVERS_SELECT="*nvidia*"',
    `"$b" -m "$m" --host 127.0.0.1 --port ${REMOTE_PORT} -l en -bs 1 -bo 1 -nt -sns >/dev/null 2>&1 & p=$!`,
    'cat >/dev/null; kill $p',
  ].join('; ');

const portFor = (id: string) => (id === LOCAL ? PORT : PORT + 20 + MACHINES.findIndex((m) => m.id === id));

/** Starts the machine's whisper-server if it isn't running; resolves once it answers. */
export function warmStt(id: string = LOCAL): Promise<void> {
  const machine = id === LOCAL ? undefined : getMachine(id);
  const key = machine ? machine.id : LOCAL;
  const running = servers.get(key);
  if (running) {
    clearTimeout(running.idle);
    running.idle = setTimeout(() => stopStt(key), IDLE_MS).unref();
    return running.up;
  }
  const port = portFor(key);
  let child: ChildProcess;
  if (machine) {
    child = sshForward(machine, port, REMOTE_PORT, remoteScript());
    child.stdout?.resume();
  } else {
    const bin = binary();
    const MODEL = model();
    if (!bin || !MODEL) return Promise.reject(new Error(`Whisper isn’t set up on this ${MACHINE}`));
    // Greedy decoding: as accurate as beam search for short speech, and quicker.
    child = spawn(bin, ['-m', MODEL, '--host', '127.0.0.1', '--port', String(port), '-l', 'en', '-bs', '1', '-bo', '1', '-nt', '-sns'], { stdio: 'ignore' });
  }
  let said = '';
  child.stderr?.on('data', (c: Buffer) => (said = (said + c).slice(-500)));
  const where = machine ? ` on ${machine.name}` : '';
  const up = (async () => {
    // Another machine's model loads onto its GPU after the connection, so it gets longer.
    for (let i = 0; i < (machine ? 160 : 60); i++) {
      if (child.exitCode !== null) throw new Error(said.trim().split('\n').pop() || `Whisper stopped while starting${where}`);
      try {
        await fetch(`http://127.0.0.1:${port}/`);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error(`Whisper didn’t start${where}`);
  })();
  const server: Server = { child, up };
  server.idle = setTimeout(() => stopStt(key), IDLE_MS).unref();
  servers.set(key, server);
  child.on('exit', () => servers.get(key) === server && servers.delete(key));
  up.catch(() => servers.get(key) === server && stopStt(key));
  return up;
}

function stopStt(key: string): void {
  const server = servers.get(key);
  servers.delete(key);
  if (!server) return;
  clearTimeout(server.idle);
  server.child.stdin?.end();
  server.child.kill(key === LOCAL ? 'SIGKILL' : 'SIGTERM');
}

process.on('exit', () => [...servers.keys()].forEach(stopStt));

// What Whisper writes for silence or a noise: nothing at all, or a sound in brackets.
const EMPTY = /^[\s.,!?…-]*$|^\s*[[(*].*[\])*]\s*$/;
// And what it makes up from a breath or a cough (a real "thank you" is kept): only taken as
// speech when the clip is long enough.
const FILLER = /^\s*(thanks for watching|you)[.!]?\s*$/i;
const SHORT_BYTES = 16000 * 2 * 2.5; // two and a half seconds of 16 kHz 16-bit audio

/**
 * What was said in a 16 kHz mono WAV, punctuated, heard on the given machine (this computer if it's
 * missing, or if that machine can't). Empty if it was only noise.
 */
export async function transcribe(wav: Buffer, id: string = LOCAL): Promise<string> {
  if (id !== LOCAL && getMachine(id)) {
    try {
      return await transcribeOn(id, wav);
    } catch (err) {
      console.warn(`Whisper on ${getMachine(id)?.name}: ${(err as Error).message}; hearing it here instead`);
    }
  }
  return transcribeOn(LOCAL, wav);
}

async function transcribeOn(id: string, wav: Buffer): Promise<string> {
  await warmStt(id);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  const res = await fetch(`http://127.0.0.1:${portFor(id)}/inference`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Whisper answered ${res.status}`);
  const text = String(((await res.json()) as { text?: string }).text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (EMPTY.test(text) || (FILLER.test(text) && wav.length < SHORT_BYTES)) return '';
  return text;
}
