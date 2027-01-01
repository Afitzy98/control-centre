import { BatteryCharging, BatteryFull, ChevronDown, Fan, HardDrive, Zap } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from './api';

// This Mac at a glance: CPU, GPU, memory and disk as meters, with temperatures, fans, power
// and the battery underneath. In the sidebar's footer (foldable to one line) and as a card on
// the phone's overview. One poll, every 5 seconds while anything shows it and the tab is open.
// It shows the machine the open chat runs on (`showStatsFor`), remembered for the other screens.

interface MacStats {
  at: number;
  /** What to call this computer: Mac, PC or computer. */
  machine?: string;
  /** Another machine's label (MACHINES), shown instead of "This …". */
  name?: string;
  cpu: { percent: number; cores: number; load: number[] };
  memory: { used: number; total: number; pressure: 'normal' | 'warning' | 'critical' | null; compressed: number | null; swapUsed: number | null };
  disk: { used: number; total: number; free: number };
  gpu: number | null;
  gpuInfo?: { temp?: number; power?: number; vramUsed?: number; vramTotal?: number } | null;
  temps: { cpu?: number; cpuAverage?: number; ssd?: number; battery?: number };
  fans: { rpm: number; max: number }[];
  power: number | null;
  battery: { percent: number; charging: boolean; plugged: boolean } | null;
  uptime: number;
}

// --- One shared reading ------------------------------------------------------------

const MACHINE_KEY = 'cc:stats-machine';

let stats: MacStats | null = null;
let machine = localStorage.getItem(MACHINE_KEY) ?? 'local';
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  const asked = machine;
  try {
    const s = await api<MacStats>(asked === 'local' ? '/stats' : `/stats?machine=${encodeURIComponent(asked)}`);
    if (asked !== machine) return;
    stats = s;
    listeners.forEach((l) => l());
  } catch {
    // keep the last reading
  }
}

/** Shows the stats of the machine a chat runs on, from now until another is picked. */
export function showStatsFor(id: string) {
  if (id === machine) return;
  machine = id;
  localStorage.setItem(MACHINE_KEY, id);
  stats = null; // never show one machine's numbers under another's name
  listeners.forEach((l) => l());
  if (listeners.size) void refresh();
}

const onVisible = () => document.visibilityState === 'visible' && void refresh();

function useMacStats(): MacStats | null {
  const [, rerender] = useState(0);
  useEffect(() => {
    const listener = () => rerender((n) => n + 1);
    listeners.add(listener);
    if (listeners.size === 1) {
      void refresh();
      timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), 5000);
      document.addEventListener('visibilitychange', onVisible);
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisible);
      }
    };
  }, []);
  return stats;
}

// --- Wording -----------------------------------------------------------------------------

/** Memory in GB as Activity Monitor counts it (binary); disk as Finder does (decimal). */
const memGB = (bytes: number) => bytes / 2 ** 30;
const diskGB = (bytes: number) => bytes / 1e9;

function gb(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)} TB`;
  return `${n >= 100 ? Math.round(n) : n.toFixed(1)} GB`;
}

function uptime(s: number): string {
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

const deg = (c: number | undefined) => (c === undefined ? '–' : `${Math.round(c)}°C`);

function fans(list: MacStats['fans']): string | null {
  if (!list.length) return null;
  const rpm = Math.round(list.reduce((n, f) => n + f.rpm, 0) / list.length / 10) * 10;
  return rpm ? `${rpm.toLocaleString()} rpm` : 'off';
}

const batteryState = (b: NonNullable<MacStats['battery']>) => (b.charging ? 'charging' : b.plugged ? 'plugged in' : 'on battery');

type Level = 'ok' | 'warn' | 'bad';

/** The four meters, each with its share, a value and a line under it. Red near full, never amber. */
function meters(s: MacStats) {
  const memPercent = Math.round((s.memory.used / s.memory.total) * 100);
  const diskPercent = Math.round((s.disk.used / s.disk.total) * 100);
  // macOS fills memory on purpose; pressure, not the share used, says when it's short.
  const memLevel: Level = s.memory.pressure === 'critical' ? 'bad' : s.memory.pressure === 'warning' ? 'warn' : 'ok';
  const list: { key: string; title: string; percent: number; level: Level; sub: string }[] = [
    {
      key: 'cpu',
      title: 'CPU',
      percent: s.cpu.percent,
      level: s.cpu.percent >= 90 || (s.temps.cpu ?? 0) >= 95 ? 'bad' : 'ok',
      sub: s.temps.cpu !== undefined ? `${deg(s.temps.cpu)} · load ${s.cpu.load[0].toFixed(1)}` : `load ${s.cpu.load[0].toFixed(1)}`,
    },
    {
      key: 'memory',
      title: 'Memory',
      percent: memPercent,
      level: memLevel,
      sub: `${memGB(s.memory.used).toFixed(1)} of ${Math.round(memGB(s.memory.total))} GB`,
    },
    {
      key: 'disk',
      title: 'Disk',
      percent: diskPercent,
      level: diskPercent >= 95 ? 'bad' : diskPercent >= 90 ? 'warn' : 'ok',
      sub: `${gb(diskGB(s.disk.free))} free`,
    },
  ];
  if (s.gpu !== null) {
    list.splice(1, 0, { key: 'gpu', title: 'GPU', percent: s.gpu, level: s.gpu >= 95 ? 'bad' : 'ok', sub: gpuSub(s) });
  }
  return list;
}

function gpuSub(s: MacStats): string {
  const g = s.gpuInfo;
  if (!g) return s.power !== null ? `${Math.round(s.power)} W system` : 'Apple GPU';
  const parts: string[] = [];
  if (g.temp !== undefined) parts.push(deg(g.temp));
  if (g.power !== undefined) parts.push(`${g.power} W`);
  if (g.vramUsed !== undefined && g.vramTotal) parts.push(`${memGB(g.vramUsed).toFixed(1)}/${Math.round(memGB(g.vramTotal))} GB`);
  return parts.join(' · ') || 'GPU';
}

function summary(s: MacStats): string {
  const parts = meters(s).map((m) => `${m.title} ${m.percent}%, ${m.sub}`);
  const t = s.temps;
  if (t.cpu !== undefined) parts.push(`CPU ${deg(t.cpu)} hottest, ${deg(t.cpuAverage)} average`);
  if (t.ssd !== undefined) parts.push(`SSD ${deg(t.ssd)}`);
  if (t.battery !== undefined) parts.push(`battery ${deg(t.battery)}`);
  const f = fans(s.fans);
  if (f) parts.push(`fans ${f}`);
  if (s.power !== null) parts.push(`drawing ${Math.round(s.power)} W`);
  if (s.battery) parts.push(`battery ${s.battery.percent}%, ${batteryState(s.battery)}`);
  if (s.memory.pressure) parts.push(`memory pressure ${s.memory.pressure}`);
  if (s.memory.swapUsed) parts.push(`${gb(memGB(s.memory.swapUsed))} swap used`);
  parts.push(`up ${uptime(s.uptime)}`);
  return `${label(s)}: ${parts.join('. ')}.`;
}

function label(s: MacStats): string {
  return s.name ?? `This ${s.machine ?? 'Mac'}`;
}

function Bar({ percent }: { percent: number }) {
  return (
    <span className="meter-bar" aria-hidden>
      <i style={{ width: `${Math.max(Math.min(percent, 100), 3)}%` }} />
    </span>
  );
}

function Meters({ s }: { s: MacStats }) {
  return (
    <div className="mac-meters">
      {meters(s).map((m) => (
        <div key={m.key} className={`meter ${m.level}`}>
          <p className="meter-row">
            <span className="meter-title">{m.title}</span>
            <b>{m.percent}%</b>
          </p>
          <Bar percent={m.percent} />
          <p className="meter-when">{m.sub}</p>
        </div>
      ))}
    </div>
  );
}

// --- The sidebar footer ------------------------------------------------------------------

const FOLDED_KEY = 'cc:mac-stats';

/** Meters with a line of sensors under them; folds to a single line, remembered in this browser. */
export function MacStatsSide() {
  const s = useMacStats();
  const [folded, setFolded] = useState(() => localStorage.getItem(FOLDED_KEY) === 'folded');
  if (!s) return null;

  function toggle() {
    setFolded(!folded);
    localStorage.setItem(FOLDED_KEY, folded ? 'open' : 'folded');
  }

  // What the meters' lines don't already say: the CPU's temperature is under CPU, power under GPU.
  const fan = fans(s.fans);
  const sensors: { key: string; label: string; icon: ReactNode; value: string; bad?: boolean }[] = [];
  if (s.temps.ssd !== undefined) sensors.push({ key: 'ssd', label: 'SSD temperature', icon: <HardDrive size={13} aria-hidden />, value: deg(s.temps.ssd), bad: s.temps.ssd >= 70 });
  if (fan) sensors.push({ key: 'fans', label: 'Fans', icon: <Fan size={13} aria-hidden />, value: fan });
  if (s.power !== null && s.gpu === null) sensors.push({ key: 'power', label: 'Power draw', icon: <Zap size={13} aria-hidden />, value: `${Math.round(s.power)} W` });
  if (s.battery && !s.battery.plugged) {
    sensors.push({ key: 'battery', label: 'On battery', icon: <BatteryFull size={13} aria-hidden />, value: `${s.battery.percent}%`, bad: s.battery.percent <= 15 });
  }
  return (
    <section className={`mac-side ${folded ? 'folded' : ''}`} aria-label={label(s)} title={summary(s)}>
      <button type="button" className="mac-head" onClick={toggle} aria-expanded={!folded}>
        {folded ? (
          <span className="mac-brief">
            CPU {s.cpu.percent}% · RAM {Math.round((s.memory.used / s.memory.total) * 100)}%
            {s.temps.cpu !== undefined && ` · ${deg(s.temps.cpu)}`}
          </span>
        ) : (
          <>
            <span className="mac-label">{label(s)}</span>
            <span className="mac-up">up {uptime(s.uptime)}</span>
          </>
        )}
        <ChevronDown size={14} className="mac-chev" aria-hidden />
      </button>
      {!folded && (
        <>
          <Meters s={s} />
          {sensors.length > 0 && (
            <p className="mac-sensors">
              {sensors.map((x) => (
                <span key={x.key} className={x.bad ? 'bad' : ''} title={x.label}>
                  {x.icon}
                  {x.value}
                </span>
              ))}
            </p>
          )}
        </>
      )}
    </section>
  );
}

// --- The card on the phone's overview -------------------------------------------------------

/** Everything, labelled: the meters, then temperatures, fans, power and the battery. */
export function MacStatsCard({ className = '' }: { className?: string }) {
  const s = useMacStats();
  if (!s) return null;
  const fan = fans(s.fans);
  const facts: { label: string; value: string; bad?: boolean }[] = [];
  if (s.temps.cpu !== undefined) facts.push({ label: 'CPU temp', value: deg(s.temps.cpu), bad: s.temps.cpu >= 95 });
  if (s.temps.ssd !== undefined) facts.push({ label: 'SSD temp', value: deg(s.temps.ssd), bad: s.temps.ssd >= 70 });
  if (s.temps.battery !== undefined) facts.push({ label: 'Battery temp', value: deg(s.temps.battery), bad: s.temps.battery >= 45 });
  if (fan) facts.push({ label: s.fans.length === 1 ? 'Fan' : 'Fans', value: fan });
  if (s.power !== null) facts.push({ label: 'Power', value: `${Math.round(s.power)} W` });
  if (s.battery) {
    facts.push({ label: s.battery.charging ? 'Charging' : s.battery.plugged ? 'Plugged in' : 'On battery', value: `${s.battery.percent}%`, bad: !s.battery.plugged && s.battery.percent <= 15 });
  }

  return (
    <section className={`mac-card ${className}`} aria-label={label(s)} title={summary(s)}>
      <p className="mac-head">
        <span className="mac-label">{label(s)}</span>
        <span className="mac-up">up {uptime(s.uptime)}</span>
      </p>
      <Meters s={s} />
      {facts.length > 0 && (
        <dl className="mac-facts">
          {facts.map((f) => (
            <div key={f.label} className={f.bad ? 'bad' : ''}>
              <dt>{f.label}</dt>
              <dd>
                {f.label === 'Charging' && <BatteryCharging size={14} aria-hidden />}
                {f.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
