import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { APP_ROOT, config } from './config.js';
import { warmStt } from './stt.js';

// The call engine: Pipecat (server/voice/call_engine.py) in DATA_DIR/voice-venv, which a call's
// phone talks to over WebRTC. It hears you (Silero VAD, Smart Turn, our Whisper), judges when
// you've finished, and speaks the agent's replies with Kokoro, cutting off when you talk over it.
// `scripts/service.sh voice` installs it. It runs on a private port, started when a call begins
// and stopped after a while with no calls; without it, calls work as before.

const PORT = config.port + 12;
const IDLE_MS = 30 * 60_000;
const SCRIPT = path.join(APP_ROOT, 'server', 'voice', 'call_engine.py');
const VENV = path.join(config.dataDir, 'voice-venv');
const PYTHON = path.join(VENV, 'bin', 'python');

let engine: ChildProcess | null = null;
let up: Promise<void> | null = null;
let idle: NodeJS.Timeout | undefined;

/** Whether calls can use the engine here: the voice venv has Pipecat in it. */
export function engineAvailable(): boolean {
  if (!existsSync(PYTHON) || !existsSync(SCRIPT)) return false;
  try {
    const lib = path.join(VENV, 'lib');
    return readdirSync(lib).some((dir) => existsSync(path.join(lib, dir, 'site-packages', 'pipecat')));
  } catch {
    return false;
  }
}

// Voices only the engine has, on trial against Kokoro, offered once their model is downloaded.
const TRIAL_VOICES: { repo: string; label: string; voices: [id: string, name: string][] }[] = [
  {
    repo: 'models--mlx-community--pocket-tts',
    label: 'Pocket',
    voices: [
      ['pocket-alba', 'Alba'],
      ['pocket-cosette', 'Cosette'],
      ['pocket-fantine', 'Fantine'],
      ['pocket-eponine', 'Eponine'],
      ['pocket-azelma', 'Azelma'],
      ['pocket-jean', 'Jean'],
    ],
  },
  {
    repo: 'models--mlx-community--Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16',
    label: 'Qwen',
    voices: [
      ['qwen-serena', 'Serena'],
      ['qwen-vivian', 'Vivian'],
      ['qwen-ryan', 'Ryan'],
      ['qwen-aiden', 'Aiden'],
    ],
  },
];

function downloaded(repo: string): boolean {
  const snapshots = path.join(config.dataDir, 'models', 'hf', 'hub', repo, 'snapshots');
  try {
    return readdirSync(snapshots).some((dir) => existsSync(path.join(snapshots, dir, 'model.safetensors')));
  } catch {
    return false;
  }
}

/** Voices only the engine has (Pocket TTS and Qwen3-TTS, on trial), once downloaded. */
export function engineVoices(): { id: string; name: string; accent: string }[] {
  return TRIAL_VOICES.filter((t) => downloaded(t.repo)).flatMap((t) => t.voices.map(([id, name]) => ({ id, name, accent: t.label })));
}

/** Starts the engine (and Whisper, which it uses) if they aren't running; resolves once it answers. */
export function warmEngine(): Promise<void> {
  clearTimeout(idle);
  idle = setTimeout(stopEngine, IDLE_MS).unref();
  const whisper = warmStt();
  if (up) return Promise.all([up, whisper]).then(() => {});
  if (!engineAvailable()) return Promise.reject(new Error('The call engine isn’t set up on this Mac'));
  const child = spawn(PYTHON, [SCRIPT, '--port', String(PORT)], {
    env: {
      ...process.env,
      HF_HOME: path.join(config.dataDir, 'models', 'hf'),
      VIRTUAL_ENV: VENV,
      PATH: `${path.join(VENV, 'bin')}:${process.env.PATH}`,
      WHISPER_URL: `http://127.0.0.1:${config.port + 11}`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  engine = child;
  // Its log, kept short: the last lines say why it stopped, if it does. CALL_ENGINE_DEBUG=1 shows it all.
  let log = '';
  child.stderr?.on('data', (chunk) => {
    log = (log + chunk).slice(-4000);
    if (process.env.CALL_ENGINE_DEBUG === '1') process.stderr.write(chunk);
  });
  const started = (up = (async () => {
    // It answers once its models are loaded: a few seconds, longer the first time after a reboot.
    for (let i = 0; i < 360; i++) {
      if (child.exitCode !== null) throw new Error(`The call engine stopped while starting. ${log.trim().split('\n').pop() ?? ''}`);
      try {
        if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('The call engine didn’t start');
  })());
  child.on('exit', (code) => {
    if (engine !== child) return;
    if (code) console.error(`Call engine exited (${code}). ${log.trim().split('\n').slice(-3).join(' | ')}`);
    engine = null;
    up = null;
  });
  started.catch(() => {
    if (engine === child) stopEngine();
  });
  return Promise.all([started, whisper]).then(() => {});
}

/** A call is still on: keep the engine (and Whisper) from stopping for being idle. */
export function touchEngine(): void {
  if (!engine) return;
  clearTimeout(idle);
  idle = setTimeout(stopEngine, IDLE_MS).unref();
  void warmStt().catch(() => {});
}

function stopEngine(): void {
  const child = engine;
  engine = null;
  up = null;
  child?.kill('SIGTERM');
}

process.on('exit', stopEngine);

/** A phone's WebRTC offer for a call, answered by the engine. */
export async function offerCall(offer: { sdp: string; type: string; voice?: string }): Promise<unknown> {
  await warmEngine();
  const res = await fetch(`http://127.0.0.1:${PORT}/offer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(offer),
  });
  if (!res.ok) throw new Error(`The call engine answered ${res.status}`);
  return res.json();
}
