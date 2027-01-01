import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT, config } from './config.js';
import { MACHINE } from './machine.js';
import { getMachine, LOCAL, statsOn } from './machines.js';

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
  /** For another machine (MACHINES), its label, shown instead of "This …". */
  name?: string;
  cpu: { percent: number; cores: number; load: number[] };
  memory: { used: number; total: number; pressure: 'normal' | 'warning' | 'critical' | null; compressed: number | null; swapUsed: number | null };
  disk: { used: number; total: number; free: number };
  gpu: number | null;
  /** The GPU's own sensors where the system shows them (Linux: amdgpu, i915/xe), else null. */
  gpuInfo: { temp?: number; power?: number; vramUsed?: number; vramTotal?: number } | null;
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
  gpuInfo?: MacStats['gpuInfo'];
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
  if (process.platform === 'linux') return linuxSensors();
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

// --- Linux: the GPU, CPU and SSD sensors in sysfs, readable without root -------------------

const readNumber = (file: string): number | undefined => {
  try {
    const n = Number(readFileSync(file, 'utf8').trim());
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
};

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** The hwmon folders, by driver name (k10temp, amdgpu, nvme…). */
function hwmons(): { name: string; dir: string }[] {
  return listDir('/sys/class/hwmon').map((h) => {
    const dir = path.join('/sys/class/hwmon', h);
    let name = '';
    try {
      name = readFileSync(path.join(dir, 'name'), 'utf8').trim();
    } catch {}
    return { name, dir };
  });
}

/** The card that reports its use, with the most video memory: the discrete one beside an iGPU. */
function linuxGpu(): Pick<Sensors, 'gpu' | 'gpuInfo'> {
  let best: { dev: string; vram: number } | null = null;
  for (const card of listDir('/sys/class/drm')) {
    if (!/^card\d+$/.test(card)) continue;
    const dev = path.join('/sys/class/drm', card, 'device');
    if (readNumber(path.join(dev, 'gpu_busy_percent')) === undefined) continue;
    const vram = readNumber(path.join(dev, 'mem_info_vram_total')) ?? 0;
    if (!best || vram > best.vram) best = { dev, vram };
  }
  if (!best) return {};
  const info: NonNullable<MacStats['gpuInfo']> = {};
  const hwmon = listDir(path.join(best.dev, 'hwmon'))[0];
  if (hwmon) {
    const dir = path.join(best.dev, 'hwmon', hwmon);
    const temp = readNumber(path.join(dir, 'temp1_input'));
    const power = readNumber(path.join(dir, 'power1_average')) ?? readNumber(path.join(dir, 'power1_input'));
    if (temp !== undefined) info.temp = Math.round(temp / 1000);
    if (power !== undefined) info.power = Math.round(power / 1e6);
  }
  const used = readNumber(path.join(best.dev, 'mem_info_vram_used'));
  if (used !== undefined && best.vram) Object.assign(info, { vramUsed: used, vramTotal: best.vram });
  return { gpu: readNumber(path.join(best.dev, 'gpu_busy_percent')), gpuInfo: info };
}

function linuxSensors(): Sensors {
  const temps: MacStats['temps'] = {};
  for (const { name, dir } of hwmons()) {
    // k10temp's first reading is Tctl (AMD), coretemp's the package (Intel).
    if ((name === 'k10temp' || name === 'coretemp') && temps.cpu === undefined) {
      const t = readNumber(path.join(dir, 'temp1_input'));
      if (t !== undefined) temps.cpu = Math.round(t / 1000);
    }
    if (name === 'nvme' && temps.ssd === undefined) {
      const t = readNumber(path.join(dir, 'temp1_input'));
      if (t !== undefined) temps.ssd = Math.round(t / 1000);
    }
  }
  return { temps, ...linuxGpu() };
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
    ...(process.env.MACHINE_NAME?.trim() && { name: process.env.MACHINE_NAME.trim() }),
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
    gpuInfo: sensors.gpuInfo ?? null,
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

// --- Another machine (MACHINES), read over SSH ---------------------------------------------------

/** Turns `statsOn`'s lines into a reading, as this computer's would be on Linux. */
function parseRemote(text: string, name: string): MacStats {
  const rows = text.split('\n').map((l) => l.trim().split(/\s+/)).filter((r) => r.length > 1);
  const all = (key: string) => rows.filter((r) => r[0] === key).map((r) => r.slice(1));
  const one = (key: string) => all(key)[0] ?? [];
  const num = (v: string | undefined) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

  // /proc/stat: cpu user nice system idle iowait irq softirq steal
  const times = (key: string) => one(key).slice(1).map(Number);
  const [a, b] = [times('cpu1'), times('cpu2')];
  const idle = (t: number[]) => (t[3] ?? 0) + (t[4] ?? 0);
  const sum = (t: number[]) => t.slice(0, 8).reduce((x, y) => x + (y || 0), 0);
  const dt = sum(b) - sum(a);
  const percent = dt > 0 ? Math.round(((dt - (idle(b) - idle(a))) / dt) * 100) : 0;

  const mem = Object.fromEntries(all('mem').map(([k, v]) => [k.replace(':', ''), Number(v) * 1024]));
  const [diskTotal, diskUsed, diskFree] = one('disk').map(Number);

  const temps: MacStats['temps'] = {};
  for (const [driver, t] of all('hwmon')) {
    const c = num(t);
    if (c === undefined) continue;
    if ((driver === 'k10temp' || driver === 'coretemp') && temps.cpu === undefined) temps.cpu = Math.round(c / 1000);
    if (driver === 'nvme' && temps.ssd === undefined) temps.ssd = Math.round(c / 1000);
  }

  // The card with the most video memory, as here; nvidia-smi's if it has one.
  let gpu: number | null = null;
  let gpuInfo: MacStats['gpuInfo'] = null;
  const cards = all('gpu').sort((x, y) => Number(y[1]) - Number(x[1]));
  const nv = one('nv')[0]?.split(',');
  if (nv && num(nv[0]) !== undefined) {
    gpu = num(nv[0])!;
    gpuInfo = {};
    if (num(nv[3]) !== undefined) gpuInfo.temp = Math.round(num(nv[3])!);
    if (num(nv[4]) !== undefined) gpuInfo.power = Math.round(num(nv[4])!);
    if (num(nv[1]) && num(nv[2]) !== undefined) Object.assign(gpuInfo, { vramTotal: num(nv[1])! * 1048576, vramUsed: num(nv[2])! * 1048576 });
  } else if (cards[0]) {
    const [busy, vram, used, temp, power] = cards[0].map(num);
    gpu = busy ?? null;
    gpuInfo = {};
    if (temp !== undefined) gpuInfo.temp = Math.round(temp / 1000);
    if (power !== undefined) gpuInfo.power = Math.round(power / 1e6);
    if (vram && used !== undefined) Object.assign(gpuInfo, { vramTotal: vram, vramUsed: used });
  }

  const [capacity, status] = one('bat');
  const plugged = all('ac').some(([online]) => online === '1');
  const battery = num(capacity) !== undefined ? { percent: num(capacity)!, charging: status === 'Charging', plugged: plugged || status === 'Charging' || status === 'Full' } : null;

  const total = mem.MemTotal ?? 0;
  return {
    at: Date.now(),
    machine: 'computer',
    name,
    cpu: { percent, cores: num(one('cores')[0]) ?? 0, load: one('load').map((n) => Math.round(Number(n) * 100) / 100) },
    memory: {
      used: total - (mem.MemAvailable ?? 0),
      total,
      pressure: null,
      compressed: null,
      swapUsed: mem.SwapTotal !== undefined ? mem.SwapTotal - (mem.SwapFree ?? 0) : null,
    },
    disk: { total: diskTotal || 0, used: diskUsed || 0, free: diskFree || 0 },
    gpu,
    gpuInfo,
    temps,
    fans: [],
    power: null,
    battery,
    uptime: Math.round(num(one('uptime')[0]) ?? 0),
  };
}

const remoteLatest = new Map<string, MacStats>();
const remotePending = new Map<string, Promise<MacStats | null>>();

/** The reading for a machine: this computer's, or another's over SSH (null if it doesn't answer). */
export function readStatsFor(id: string | undefined): Promise<MacStats | null> {
  const machine = getMachine(id);
  if (!machine || machine.id === LOCAL) return readStats();
  const last = remoteLatest.get(machine.id);
  if (last && Date.now() - last.at < FRESH_MS) return Promise.resolve(last);
  let p = remotePending.get(machine.id);
  if (!p) {
    p = statsOn(machine.id)
      .then((text) => {
        if (text === null) return null;
        const s = parseRemote(text, machine.name);
        remoteLatest.set(machine.id, s);
        return s;
      })
      .finally(() => remotePending.delete(machine.id));
    remotePending.set(machine.id, p);
  }
  return p;
}
