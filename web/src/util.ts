import type { Profile, RunStatus } from './types';

export const STATUS_LABEL: Record<RunStatus, string> = {
  running: 'Working',
  waiting: 'Needs you',
  done: 'Done',
  error: 'Failed',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
};

export const PROFILES: Profile[] = ['auto', 'full', 'edits', 'ask', 'readonly'];

export const PROFILE_LABEL: Record<Profile, { name: string; hint: string }> = {
  auto: { name: 'Auto', hint: 'Runs what Claude Code judges safe and asks you only when unsure.' },
  full: { name: 'Full access', hint: 'Runs every edit and command with no checks at all.' },
  edits: { name: 'Edits only', hint: 'Edits files freely. Commands wait for your approval.' },
  ask: { name: 'Ask me', hint: 'Every edit and command waits for your approval.' },
  readonly: { name: 'Read only', hint: 'Reads and searches. Never edits or runs commands.' },
};

export const MODEL_SUGGESTIONS = ['opus', 'sonnet', 'haiku'];

export const modelLabel = (m: string) => (m ? m[0].toUpperCase() + m.slice(1) : 'Default');

export const isLive = (s: RunStatus) => s === 'running' || s === 'waiting';

export function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 45) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function duration(ms: number | null | undefined): string {
  if (ms == null) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function cost(usd: number | null | undefined): string {
  if (usd == null) return '';
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

/** Shows a path relative to the project folder, and the home folder as ~. */
export function shortPath(p: string, base?: string): string {
  if (!p) return '';
  if (base && p.startsWith(`${base}/`)) return p.slice(base.length + 1);
  return p.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

/** A stable hue per project name for its monogram tile: anywhere on the wheel except the
 * amber-to-olive band (40 to 115), since amber means "needs you". */
export function hueFor(name: string): number {
  let h = 2166136261;
  for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (115 + ((h >>> 0) % 285)) % 360;
}

export function initials(name: string): string {
  const words = name.replace(/[-_.]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0]?.[0] ?? '?').toUpperCase();
}

/** What a tool call did, as a verb and its target. */
export function describeTool(name: string, input: any, base?: string): { verb: string; target: string } {
  const i = input && typeof input === 'object' ? input : {};
  const file = shortPath(i.file_path ?? i.notebook_path ?? '', base);
  switch (name) {
    case 'Read':
      return { verb: 'Read', target: file };
    case 'Write':
      return { verb: 'Wrote', target: file };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { verb: 'Edited', target: file };
    case 'Bash':
      return { verb: 'Ran', target: i.command ?? '' };
    case 'Grep':
      return { verb: 'Searched for', target: i.pattern ?? '' };
    case 'Glob':
      return { verb: 'Listed', target: i.pattern ?? '' };
    case 'WebSearch':
      return { verb: 'Searched the web for', target: i.query ?? '' };
    case 'WebFetch':
      return { verb: 'Opened', target: i.url ?? '' };
    case 'Agent':
    case 'Task':
      return { verb: 'Delegated', target: i.description ?? '' };
    case 'TodoWrite':
      return { verb: 'Updated the plan', target: '' };
    default: {
      const s = ['description', 'command', 'query', 'path', 'url'].map((k) => i[k]).find((v) => typeof v === 'string');
      return { verb: name.replace(/^mcp__[^_]+__/, ''), target: s ?? '' };
    }
  }
}
