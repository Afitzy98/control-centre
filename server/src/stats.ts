import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT, config } from './config.js';
import { MACHINE } from './machine.js';

const run = promisify(execFile);

/**
 * This Mac at a glance: CPU, memory, disk, and the sensors (temperatures, fans, power draw,
 * GPU use, the battery). CPU and disk come from Node; memory and the sensors from a small
 * Swift helper (`server/sensors/mac-sensors.swift`), compiled into DATA_DIR/bin the first
 * time stats are asked for, since none of it is reachable from Node and none of it needs root.
 * Until the helper is built, or without Xcode's command line tools, those parts are missing.
 */

export interface MacStats {
  at: number;
  /** What to call this computer: Mac, PC (WSL) or computer. */
  machine: string;
  cpu: { percent: number; cores: number; load: number[] };
  memory: { used: number; total: number; pressure: 'normal' | 'warning' | 'critical' | null; compressed: number | null; swapUsed: number | null };
  disk: { used: number; total: number; free: number };
  gpu: number | null;
  temps: { cpu?: number; cpuAverage?: number; ssd?: number; battery?: number };
  fans: { rpm: number; max: number }[];
  power: number | null;
  battery: { percent: number; charging: boolean; plugged: boolean } | null;
  uptime: number;
}

interface Sensors {
  memory?: { used?: number; compressed?: number; pressure?: MacStats['memory']['pressure']; swapUsed?: number };
  temps?: MacStats['temps'];
  fans?: MacStats['fans'];
  power?: number;
  gpu?: number;
  battery?: MacStats['battery'];
}

const SOURCE = path.join(APP_ROOT, 'server', 'sensors', 'mac-sensors.swift');

// --- The helper --------------------------------------------------------------------------

let helper: string | null = null;
let building: Promise<void> | null = null;
let unavailable = process.platform !== 'darwin';

/** Builds the helper once per version of its source; later calls find it already there. */
function buildHelper(): Promise<void> {
  building ??= (async () => {
    const hash = createHash('sha256').update(readFileSync(SOURCE)).digest('hex').slice(0, 12);
    const dir = path.join(config.dataDir, 'bin');
    const target = path.join(dir, `mac-sensors-${hash}`);
    if (!existsSync(target)) {
      mkdirSync(dir, { recursive: true });
      const partial = `${target}.${process.pid}.partial`;
      await run('/usr/bin/xcrun', ['swiftc', '-O', SOURCE, '-o', partial], { timeout: 180_000 });
      renameSync(partial, target);
    }
    helper = target;
  })().catch((err) => {
    unavailable = true;
    console.warn(`Mac sensors unavailable: ${(err as Error).message.split('\n')[0]}`);
  });
  return building;
}

// Find (or build) the helper as the server starts, so the first reading has the sensors too.
if (!unavailable) void buildHelper();

async function readSensors(): Promise<Sensors> {
  if (unavailable) return {};
  if (!helper) {
    void buildHelper();
    return {};
  }
  try {
    const { stdout } = await run(helper, [], { timeout: 5000 });
    return JSON.parse(stdout) as Sensors;
  } catch {
    return {};
  }
}

// --- CPU, as the share of time not idle since the last reading -----------------------------

interface CpuSample {
  at: number;
  idle: number;
  total: number;
}

function sampleCpu(): CpuSample {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { at: Date.now(), idle, total };
}

let lastCpu: CpuSample | null = null;

async function cpuPercent(): Promise<number> {
  // A stale sample would average over minutes; take a fresh pair instead.
  if (!lastCpu || Date.now() - lastCpu.at > 30_000) {
    lastCpu = sampleCpu();
    await new Promise((r) => setTimeout(r, 400));
  }
  const now = sampleCpu();
  const total = now.total - lastCpu.total;
  const busy = total - (now.idle - lastCpu.idle);
  lastCpu = now;
  return total > 0 ? Math.round((busy / total) * 100) : 0;
}

// --- Disk: the startup volume, whose free space every APFS volume on it shares --------------

async function disk(): Promise<MacStats['disk']> {
  const s = await statfs(process.platform === 'darwin' ? '/System/Volumes/Data' : '/');
  const total = s.blocks * s.bsize;
  const free = s.bavail * s.bsize;
  return { total, free, used: total - free };
}

// --- Linux: memory in use as it counts it, leaving out the cache it can take back -------------

function linuxMemoryUsed(total: number): number | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const available = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1];
    return available ? total - Number(available) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

// --- One reading, shared by everyone asking within a few seconds ----------------------------

const FRESH_MS = 2500;
let latest: MacStats | null = null;
let pending: Promise<MacStats> | null = null;

async function measure(): Promise<MacStats> {
  const [percent, sensors, d] = await Promise.all([cpuPercent(), readSensors(), disk()]);
  const total = os.totalmem();
  return {
    at: Date.now(),
    machine: MACHINE,
    cpu: { percent, cores: os.cpus().length, load: os.loadavg().map((n) => Math.round(n * 100) / 100) },
    memory: {
      used: sensors.memory?.used ?? linuxMemoryUsed(total) ?? total - os.freemem(),
      total,
      pressure: sensors.memory?.pressure ?? null,
      compressed: sensors.memory?.compressed ?? null,
      swapUsed: sensors.memory?.swapUsed ?? null,
    },
    disk: d,
    gpu: sensors.gpu ?? null,
    temps: sensors.temps ?? {},
    fans: sensors.fans ?? [],
    power: sensors.power ?? null,
    battery: sensors.battery ?? null,
    uptime: Math.round(os.uptime()),
  };
}

export function readStats(): Promise<MacStats> {
  if (latest && Date.now() - latest.at < FRESH_MS) return Promise.resolve(latest);
  pending ??= measure()
    .then((s) => (latest = s))
    .finally(() => (pending = null));
  return pending;
}
