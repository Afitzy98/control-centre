import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Load .env from the app root (Node 21.7+). Real environment variables win.
const envFile = path.join(APP_ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
// An empty key in .env would stop the SDK falling back to your Claude Code login.
if (process.env.ANTHROPIC_API_KEY === '') delete process.env.ANTHROPIC_API_KEY;

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

function optionalNumber(value: string | undefined): number | undefined {
  if (!value || value.trim() === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Expected a number, got "${value}"`);
  return n;
}

export const config = {
  port: Number(process.env.PORT ?? 4600),
  host: process.env.HOST ?? '127.0.0.1',
  token: process.env.CONTROL_TOKEN ?? '',
  tailscaleUsers: (process.env.TAILSCALE_USERS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  dataDir: expandHome(process.env.DATA_DIR ?? '~/.control-centre'),
  projectRoots: (process.env.PROJECT_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(expandHome),
  maxConcurrentRuns: optionalNumber(process.env.MAX_CONCURRENT_RUNS) ?? 3,
  maxBudgetUsd: optionalNumber(process.env.MAX_BUDGET_USD),
  defaultProfile: process.env.DEFAULT_PROFILE?.trim() || 'auto',
  // Compact a chat once the agent finishes a turn with its context at least this full (percent); 0 turns it off.
  autoCompactPercent: optionalNumber(process.env.AUTO_COMPACT_PERCENT) ?? 50,
  webDir: path.join(APP_ROOT, 'dist', 'web'),
};

// `scripts/service.sh deploy` creates this file; the server restarts itself once no runs are active.
export const RESTART_FLAG = path.join(config.dataDir, 'restart-requested');
// While a restart waits, the server lists the runs it's waiting for here, for the deploy to print.
export const RESTART_WAITING = path.join(config.dataDir, 'restart-waiting');

if (!config.token && config.tailscaleUsers.length === 0) {
  console.error('Set TAILSCALE_USERS (your Tailscale login) or CONTROL_TOKEN (`npm run token`) in .env.');
  process.exit(1);
}
