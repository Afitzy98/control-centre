import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { db } from './db.js';
import { MACHINE } from './machine.js';
import { listProjects, ValidationError } from './projects.js';
import { localImage, plotsDir } from './uploads.js';

// Other computers agents can run on. The control centre itself, its chats and their history stay
// on this computer; a run on another machine starts Claude Code there over SSH, with its stdin and
// stdout carried back, so to the SDK (and its approvals, hooks and in-process MCP tools, which all
// go over that stream) it's just another Claude Code process. The project's folder must be on that
// machine too, at the same place under its home folder. Claude Code sessions live on whichever
// machine ran them, so a chat that moves takes its session file along.
//
// MACHINES in .env lists them: `Laptop=me@100.100.1.2,Studio=studio` (a label, then what ssh
// connects to: user@host or a Host from ~/.ssh/config). The machine needs Claude Code signed in
// on it, and SSH keys this computer can use without a password.

export interface Machine {
  /** 'local' for this computer, else the label in lower case. */
  id: string;
  name: string;
  /** What `ssh` connects to; empty for this computer. */
  ssh: string;
}

export const LOCAL = 'local';
// MACHINE_NAME names the computer the app runs on ("Desktop"), since "This computer" reads wrong
// from a browser on another one.
export const LOCAL_MACHINE: Machine = { id: LOCAL, name: process.env.MACHINE_NAME?.trim() || `This ${MACHINE}`, ssh: '' };

export const MACHINES: Machine[] = (process.env.MACHINES ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .flatMap((entry) => {
    const [name, ssh] = entry.split('=').map((s) => s?.trim() ?? '');
    // One argument to ssh: a host, maybe with a user. No spaces or options.
    if (!name || !ssh || !/^[\w.@:%+-]+$/.test(ssh) || ssh.startsWith('-')) {
      console.error(`MACHINES: skipping "${entry}" (expected Label=user@host)`);
      return [];
    }
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return id === LOCAL ? [] : [{ id, name, ssh }];
  });

export const getMachine = (id: string | null | undefined): Machine | undefined =>
  !id || id === LOCAL ? LOCAL_MACHINE : MACHINES.find((m) => m.id === id);

export const isMachine = (id: unknown): id is string => typeof id === 'string' && getMachine(id) !== undefined;

/** A machine's name for copy. */
export const machineName = (id: string | null | undefined) => getMachine(id)?.name ?? 'a removed machine';

const SSH = process.env.SSH_COMMAND || 'ssh';
// One connection per machine, shared by runs, checks and copies, so each costs no new handshake.
// A machine's host key is learnt the first time (over Tailscale), then held to.
const sshOptions = () => {
  const sockets = path.join(config.dataDir, 'ssh');
  mkdirSync(sockets, { recursive: true, mode: 0o700 });
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=5',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${sockets}/%C`,
    '-o', 'ControlPersist=120',
  ];
};

// --- SSH ------------------------------------------------------------------------------------
// Commands go to the remote login shell (bash, zsh or fish) as `sh -c '<script>'`, so a script
// must hold no single quotes. Anything that varies (paths, arguments, file contents) goes on
// stdin, never in the command line, so nothing needs quoting and no secret shows in `ps`.

function sshSpawn(machine: Machine, script: string): ChildProcessWithoutNullStreams {
  if (script.includes("'")) throw new Error('Remote scripts must not contain single quotes');
  return spawn(SSH, [...sshOptions(), machine.ssh, `sh -c '${script}'`]);
}

/**
 * Its own connection (not the shared master, so the forward ends with it), forwarding `local` on
 * this computer to `remote` on the machine while `script` runs there.
 */
export function sshForward(machine: Machine, local: number, remote: number, script: string): ChildProcessWithoutNullStreams {
  if (script.includes("'")) throw new Error('Remote scripts must not contain single quotes');
  const options = sshOptions().map((o) => (o.startsWith('ControlMaster=') ? 'ControlMaster=no' : o.startsWith('ControlPath=') ? 'ControlPath=none' : o));
  return spawn(SSH, [...options, '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${local}:127.0.0.1:${remote}`, machine.ssh, `sh -c '${script}'`]);
}

/** A line of base64, for the remote end to read with `read -r` and decode. */
const line = (text: string) => Buffer.from(text).toString('base64') + '\n';
// Reads a line from stdin into $v, decoded.
const READ = 'IFS= read -r l; v=$(printf %s "$l" | base64 -d)';

interface Ran {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** Runs a script on the machine, with `input` on its stdin (a string, or a file to stream after a line). */
function sshRun(machine: Machine, script: string, input: string | { file: string; before: string } = '', timeoutMs = 30_000): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = sshSpawn(machine, script);
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => (err = (err + c).slice(-4000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: err.trim() });
    });
    child.stdin.on('error', () => {}); // a remote end that's gone shows in the exit code
    if (typeof input === 'string') child.stdin.end(input);
    else {
      child.stdin.write(input.before);
      createReadStream(input.file).pipe(child.stdin);
    }
  });
}

/** What ssh said went wrong, in a line. */
function sshDetail(ran: Ran): string {
  return ran.stderr.split('\n').filter((l) => l.trim() && !/^Warning: Permanently added/.test(l)).pop() ?? `exit code ${ran.code}`;
}

// --- Is it there ------------------------------------------------------------------------------

export type Probe =
  | {
      ok: true;
      home: string;
      /** The Claude Code it runs: the SDK's own in its control-centre checkout, else its install. */
      binary: string;
      at: number;
    }
  | { ok: false; error: string; at: number };

// Its home, then the Claude Code to run: the checkout's bundled one first, as it matches the SDK.
const PROBE_SCRIPT = [
  'printf "%s\\n" "$HOME"',
  'case $(uname -s) in Darwin) o=darwin;; *) o=linux;; esac',
  'case $(uname -m) in x86_64) a=x64;; aarch64|arm64) a=arm64;; *) a=$(uname -m);; esac',
  'b=',
  'for c in "$HOME/control-centre/node_modules/@anthropic-ai/claude-agent-sdk-$o-$a/claude" "$HOME/.local/bin/claude"; do [ -x "$c" ] && { b=$c; break; }; done',
  '[ -n "$b" ] || b=$(command -v claude 2>/dev/null)',
  'printf "%s\\n" "$b"',
].join('; ');

// --- Its stats, for the stats panel -------------------------------------------------------------
// Raw readings as "<key> <values>" lines (Linux only), parsed by stats.ts: two /proc/stat samples
// half a second apart for the CPU, memory, disk, the hwmon temperatures, the GPU (amdgpu/i915 in
// sysfs, else nvidia-smi) and the battery. No single quotes: awk programs are in double quotes.

const STATS_SCRIPT = [
  's1=$(head -1 /proc/stat); sleep 0.5; s2=$(head -1 /proc/stat)',
  'echo "cpu1 $s1"; echo "cpu2 $s2"',
  'echo "cores $(nproc)"',
  'echo "load $(cut -d" " -f1-3 /proc/loadavg)"',
  'echo "uptime $(cut -d" " -f1 /proc/uptime)"',
  'awk "/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {print \\"mem\\", \\$1, \\$2}" /proc/meminfo',
  'df -P -B1 / | tail -1 | awk "{print \\"disk\\", \\$2, \\$3, \\$4}"',
  'for h in /sys/class/hwmon/hwmon*; do echo "hwmon $(cat $h/name 2>/dev/null) $(cat $h/temp1_input 2>/dev/null)"; done',
  'for c in /sys/class/drm/card[0-9]*; do d=$c/device; [ -f $d/gpu_busy_percent ] || continue; echo "gpu $(cat $d/gpu_busy_percent) $(cat $d/mem_info_vram_total 2>/dev/null || echo 0) $(cat $d/mem_info_vram_used 2>/dev/null || echo 0) $(cat $d/hwmon/hwmon*/temp1_input 2>/dev/null | head -1) $(cat $d/hwmon/hwmon*/power1_average 2>/dev/null | head -1)"; done',
  'command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=utilization.gpu,memory.total,memory.used,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null | head -1 | tr -d " " | sed "s/^/nv /"',
  'for b in /sys/class/power_supply/BAT*; do [ -f $b/capacity ] && echo "bat $(cat $b/capacity) $(cat $b/status)"; done',
  'for a in /sys/class/power_supply/*; do [ "$(cat $a/type 2>/dev/null)" = Mains ] && echo "ac $(cat $a/online)"; done',
  'true',
].join('; ');

/** The machine's raw stats lines, or null if it didn't answer. */
export async function statsOn(id: string): Promise<string | null> {
  const machine = getMachine(id);
  if (!machine?.ssh) return null;
  try {
    const ran = await sshRun(machine, STATS_SCRIPT, '', 8000);
    return ran.code === 0 ? ran.stdout.toString() : null;
  } catch {
    return null;
  }
}

const probes = new Map<string, Probe>();
const checking = new Map<string, Promise<Probe>>();
const PROBE_FRESH_MS = 30_000;

/** Whether the machine answers over SSH, and what runs need from it. Kept 30 s. */
export function probe(machine: Machine, fresh = false): Promise<Probe> {
  const cached = probes.get(machine.id);
  if (!fresh && cached && Date.now() - cached.at < PROBE_FRESH_MS) return Promise.resolve(cached);
  let pending = checking.get(machine.id);
  if (!pending) {
    pending = (async (): Promise<Probe> => {
      try {
        const ran = await sshRun(machine, PROBE_SCRIPT, '', 12_000);
        const [home, binary] = ran.stdout.toString().split('\n').map((s) => s.trim());
        if (ran.code !== 0 || !home?.startsWith('/')) return { ok: false, error: sshDetail(ran), at: Date.now() };
        if (!binary) return { ok: false, error: `Claude Code isn't installed on ${machine.name}`, at: Date.now() };
        rememberHome(machine.id, home);
        return { ok: true, home, binary, at: Date.now() };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e), at: Date.now() };
      }
    })().then((result) => {
      probes.set(machine.id, result);
      checking.delete(machine.id);
      return result;
    });
    checking.set(machine.id, pending);
  }
  return pending;
}

/** The last thing known about a machine, checking again in the background once it's 30 s old. */
export async function machineStatus(machine: Machine): Promise<Probe> {
  const cached = probes.get(machine.id);
  if (!cached) return probe(machine);
  if (Date.now() - cached.at >= PROBE_FRESH_MS) void probe(machine);
  return cached;
}

/** The machine, checked now (or in the last 30 s, with `fresh` false): it's offline if it doesn't answer. */
async function ready(machine: Machine, fresh = true): Promise<Extract<Probe, { ok: true }>> {
  const p = await probe(machine, fresh);
  if (!p.ok) throw new ValidationError(`${machine.name} is offline (${p.error})`);
  return p;
}

// Each machine's home folder, kept so its paths can be read after a restart while it's away.
function rememberHome(id: string, home: string): void {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(`machine_home:${id}`, home);
}

function knownHome(id: string): string | undefined {
  if (id === LOCAL) return LOCAL_HOME;
  const p = probes.get(id);
  if (p?.ok) return p.home;
  return (db.prepare('SELECT value FROM kv WHERE key = ?').get(`machine_home:${id}`) as { value: string } | undefined)?.value;
}

async function homeOf(id: string): Promise<string> {
  const machine = getMachine(id);
  if (!machine) throw new ValidationError('That machine is no longer in MACHINES');
  return machine.id === LOCAL ? LOCAL_HOME : (await ready(machine, false)).home;
}

// --- Paths -------------------------------------------------------------------------------------
// The same place under each home folder: /home/me/Projects/app here is ~/Projects/app there.

const LOCAL_HOME = homedir();

const under = (p: string, root: string) => p === root || p.startsWith(root + '/');

export const toRemote = (p: string, home: string) => (under(p, LOCAL_HOME) ? home + p.slice(LOCAL_HOME.length) : p);
const fromRemote = (p: string, home: string) => (under(p, home) ? LOCAL_HOME + p.slice(home.length) : p);

/** Every mention of one home folder in a piece of text, as another's (/home/me, not /home/meg). */
export function rehome(text: string, from: string, to: string = LOCAL_HOME): string {
  if (from === to) return text;
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${escaped}(?![\\w.-])`, 'g'), to);
}

// --- Files -------------------------------------------------------------------------------------

async function readOn(id: string, file: string): Promise<Buffer | null> {
  const machine = getMachine(id);
  if (!machine) return null;
  if (machine.id === LOCAL) return existsSync(file) ? readFileSync(file) : null;
  const ran = await sshRun(machine, `${READ}; [ -f "$v" ] || exit 3; cat "$v"`, line(file), 120_000);
  return ran.code === 0 ? ran.stdout : null;
}

/** Writes a file on a machine from a file here. */
async function writeOn(id: string, file: string, from: string): Promise<void> {
  const machine = getMachine(id);
  if (!machine) throw new ValidationError('That machine is no longer in MACHINES');
  if (machine.id === LOCAL) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, readFileSync(from));
    return;
  }
  const ran = await sshRun(machine, `${READ}; mkdir -p "$(dirname "$v")" && cat > "$v.part" && mv "$v.part" "$v"`, { file: from, before: line(file) }, 10 * 60_000);
  if (ran.code !== 0) throw new ValidationError(`Couldn't copy a file to ${machine.name}: ${sshDetail(ran)}`);
}

/** Copies files attached to a message to the machine, to the same place under its home. */
export async function sendFiles(id: string, files: string[]): Promise<void> {
  const home = await homeOf(id);
  for (const file of files) await writeOn(id, toRemote(file, home), file);
}

/** Brings plots the agent saved on the machine (in the last day) into this computer's plots folder. */
export async function pullPlots(id: string): Promise<void> {
  const machine = getMachine(id);
  const home = knownHome(id);
  if (!machine || machine.id === LOCAL || !home) return;
  const ran = await sshRun(machine, `${READ}; cd "$v" 2>/dev/null || exit 0; find . -type f -mmin -1440 -print0 | tar --null -T - -cf -`, line(toRemote(plotsDir(), home)), 120_000);
  if (ran.code !== 0 || !ran.stdout.length) return;
  mkdirSync(plotsDir(), { recursive: true });
  await new Promise<void>((resolve) => {
    const tar = spawn('tar', ['-x', '--skip-old-files', '-C', plotsDir()], { stdio: ['pipe', 'ignore', 'ignore'] });
    tar.on('error', () => resolve());
    tar.on('close', () => resolve());
    tar.stdin.on('error', () => {});
    tar.stdin.end(ran.stdout);
  });
}

// --- Sessions ----------------------------------------------------------------------------------
// Claude Code keeps a session at ~/.claude/projects/<its folder, with every other character a dash>/<id>.jsonl.

const sessionDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/**
 * Copies a chat's session from the machine it last ran on to the one its next run is on, so that
 * run can resume it. Paths in it move from one home folder to the other.
 */
export async function moveSession(sessionId: string, from: string, to: string, localCwd: string): Promise<void> {
  if (!/^[\w-]+$/.test(sessionId)) return;
  const [fromHome, toHome] = await Promise.all([homeOf(from), homeOf(to)]);
  const data = await readOn(from, `${fromHome}/.claude/projects/${sessionDir(toRemote(localCwd, fromHome))}/${sessionId}.jsonl`);
  if (!data) throw new ValidationError(`Couldn't find this chat's conversation on ${machineName(from)}.`);
  const tmp = path.join(tmpdir(), `cc-session-${sessionId}.jsonl`);
  writeFileSync(tmp, rehome(data.toString('utf8'), fromHome, toHome));
  await writeOn(to, `${toHome}/.claude/projects/${sessionDir(toRemote(localCwd, toHome))}/${sessionId}.jsonl`, tmp);
}

// --- Running Claude Code there -----------------------------------------------------------------

/**
 * Reads the run's settings from stdin, one base64 line each (C: its folder, E: an environment
 * variable, A: an argument, B: the Claude Code to run, P: where to note its process id, for a
 * stop) up to an empty line, then becomes Claude Code, which reads the rest of stdin as usual.
 * `read` takes a byte at a time from a pipe, so none of Claude Code's input is lost.
 */
const LAUNCH = [
  'b=claude',
  'while IFS= read -r l; do [ -z "$l" ] && break; v=$(printf %s "${l#?}" | base64 -d); case $l in ' +
    'C*) cd "$v" 2>/dev/null || { echo "There is no folder $v on this machine. Put the project there (git clone it) and try again." >&2; exit 97; };; ' +
    'E*) export "$v";; A*) set -- "$@" "$v";; B*) b=$v;; P*) mkdir -p "$(dirname "$v")"; echo $$ > "$v";; esac; done',
  'exec "$b" "$@"',
].join('; ');

// Never sent: the other machine uses its own Claude Code login.
const SECRET = /TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL/i;
// This computer's own settings, which the other machine has its own of.
const KEEP_LOCAL = new Set(['PATH', 'HOME', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK']);

export interface RemoteLaunch {
  machine: Machine;
  home: string;
  binary: string;
}

/** Gets a machine ready for a run: reachable, with Claude Code and the project's folder on it. */
export async function prepareLaunch(id: string, localCwd: string): Promise<RemoteLaunch> {
  const machine = getMachine(id);
  if (!machine || machine.id === LOCAL) throw new ValidationError('That machine is no longer in MACHINES. Choose another in the composer.');
  const p = await ready(machine);
  const cwd = toRemote(localCwd, p.home);
  const found = await sshRun(machine, `${READ}; [ -d "$v" ] && echo yes || echo no`, line(cwd), 15_000);
  if (found.stdout.toString().trim() !== 'yes') {
    throw new ValidationError(`${machine.name} has no ${cwd}. Put the project there (git clone it) and send again, or switch to ${LOCAL_MACHINE.name}.`);
  }
  return { machine, home: p.home, binary: p.binary };
}

// In /tmp, so the few a stop leaves behind go at the next reboot.
const pidFile = (_remote: RemoteLaunch, runId: string) => `/tmp/control-centre-claude-${runId}.pid`;

/** Starts Claude Code on the machine; the SDK talks to it through the returned process's stdin and stdout. */
export function launch(remote: RemoteLaunch, runId: string, opts: { args: string[]; cwd?: string; env: Record<string, string | undefined> }): ChildProcessWithoutNullStreams {
  const child = sshSpawn(remote.machine, LAUNCH);
  let header = '';
  if (opts.cwd) header += 'C' + line(toRemote(opts.cwd, remote.home));
  // What the run and the SDK set on top of this server's own environment (the app's own always).
  for (const [key, value] of Object.entries(opts.env)) {
    if (value === undefined || KEEP_LOCAL.has(key) || SECRET.test(key)) continue;
    if (process.env[key] === value && !/^(CONTROL_CENTRE_|CLAUDE_AGENT_SDK_|CLAUDE_CODE_ENTRYPOINT$)/.test(key)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    header += 'E' + line(`${key}=${rehome(value, LOCAL_HOME, remote.home)}`);
  }
  for (const arg of opts.args) header += 'A' + line(rehome(arg, LOCAL_HOME, remote.home));
  header += 'B' + line(remote.binary) + 'P' + line(pidFile(remote, runId)) + '\n';
  child.stdin.write(header);
  return child;
}

/** Stops Claude Code on the machine, for a run aborted before its input closed. */
export function stopRemote(remote: RemoteLaunch, runId: string): void {
  void sshRun(remote.machine, `${READ}; [ -f "$v" ] && kill -TERM $(cat "$v") 2>/dev/null; rm -f "$v"`, line(pidFile(remote, runId)), 15_000).catch(() => {});
}

/** The arguments the SDK gave its Claude Code, without the program (and script) in front of them. */
export function cliArgs(command: string, args: string[]): string[] {
  if (path.basename(command).startsWith('claude')) return args;
  const first = args.findIndex((a) => a.startsWith('-'));
  return first === -1 ? [] : args.slice(first);
}

// --- Pictures agents made there ------------------------------------------------------------------

const PICTURE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };

/**
 * An image an agent on another machine put in its reply, by its path there. Plots already brought
 * here (pullPlots) are served from here; anything else only from where this computer would serve
 * it from (a project, the plots folder, the temp folders), mapped across and fetched over SSH.
 */
export async function remoteImage(requested: string): Promise<{ data: Buffer; type: string } | undefined> {
  if (!path.isAbsolute(requested) || path.normalize(requested) !== requested) return undefined;
  const type = PICTURE_TYPES[path.extname(requested).slice(1).toLowerCase()];
  if (!type) return undefined;
  const roots = [plotsDir(), tmpdir(), '/tmp', ...listProjects().map((p) => p.path)];
  for (const machine of MACHINES) {
    const home = knownHome(machine.id);
    if (!home) continue;
    const local = fromRemote(requested, home);
    if (!roots.some((root) => under(local, root))) continue;
    const here = local !== requested && under(local, plotsDir()) ? localImage(local) : undefined;
    if (here) return { data: readFileSync(here.file), type: here.type };
    if (!(await machineStatus(machine)).ok) continue;
    const data = await readOn(machine.id, requested).catch(() => null);
    if (data && data.length < 30e6) return { data, type };
  }
  return undefined;
}

/** The last bytes of a background command's output on a machine, for the chat's little terminal. */
export async function remoteTail(id: string, file: string, bytes: number): Promise<Buffer | null> {
  const machine = getMachine(id);
  if (!machine || machine.id === LOCAL || !/^\/[\w./-]+$/.test(file)) return null;
  const ran = await sshRun(machine, `${READ}; [ -f "$v" ] || exit 3; tail -c ${Math.floor(bytes)} "$v"`, line(file), 10_000).catch(() => null);
  return ran?.code === 0 ? ran.stdout : null;
}
