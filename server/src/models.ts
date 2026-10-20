import { query, type EffortLevel, type ModelInfo, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { homedir } from 'node:os';
import { db } from './db.js';

// The models to offer, as Claude Code lists them (its /model picker), with the effort levels
// each takes. Asking costs no tokens: a session is opened, asked, and closed before any prompt.
// The answer is kept for a day; until there is one, a short built-in list stands in.

export const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface ModelOption {
  /** What goes in the run's model option: an alias like "opus", "opus[1m]", or a full id. */
  value: string;
  label: string;
  description: string;
  efforts: EffortLevel[];
  /** "main" for the current family, "other" for older and dated versions. */
  group: 'main' | 'other';
}

const KEY = 'models';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const FALLBACK: ModelOption[] = [
  { value: 'opus[1m]', label: 'Opus 5.5 · 1M context', description: 'Opus with room for very long sessions', efforts: EFFORTS, group: 'main' },
  { value: 'opus', label: 'Opus 5.5', description: 'For complex work and everyday tasks', efforts: EFFORTS, group: 'main' },
  { value: 'sonnet', label: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', efforts: EFFORTS, group: 'main' },
  { value: 'haiku', label: 'Haiku 5.5', description: 'Fastest for quick answers', efforts: EFFORTS, group: 'main' },
];

interface Cached {
  at: number;
  models: ModelInfo[];
}

function load(): Cached | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KEY) as { value: string } | undefined;
  try {
    return row ? (JSON.parse(row.value) as Cached) : null;
  } catch {
    return null;
  }
}

/** Claude Code's list as options: its aliases first, each Opus with a 1M-context twin, then the dated versions. */
function toOptions(models: ModelInfo[]): ModelOption[] {
  const options: ModelOption[] = [];
  for (const m of models) {
    if (m.value === 'default') continue; // the picker has its own Default, which says what it resolves to
    const option: ModelOption = {
      value: m.value,
      label: m.displayName,
      description: m.description,
      efforts: m.supportsEffort === false ? [] : (m.supportedEffortLevels ?? EFFORTS),
      group: m.value.startsWith('claude-') ? 'other' : 'main',
    };
    if (m.value === 'opus') {
      options.push({ ...option, value: 'opus[1m]', label: `${m.displayName} · 1M context`, description: 'Opus with room for very long sessions' });
    }
    options.push(option);
  }
  return options.length ? options : FALLBACK;
}

let refreshing: Promise<void> | null = null;

/** Asks Claude Code for its models, unless the list is fresh or this is the fake agent. */
export function refreshModels(force = false): Promise<void> {
  if (process.env.FAKE_AGENT === '1') return Promise.resolve();
  const cached = load();
  if (!force && cached && Date.now() - cached.at < MAX_AGE_MS) return Promise.resolve();
  refreshing ??= (async () => {
    // A prompt that never arrives: the session starts and answers control requests, nothing is sent.
    const never: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
    const q = query({ prompt: never, options: { cwd: homedir(), settingSources: [], env: { ...process.env } } });
    try {
      const models = await Promise.race([
        q.supportedModels(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), 20000).unref()),
      ]);
      if (models.length) {
        db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
          KEY,
          JSON.stringify({ at: Date.now(), models } satisfies Cached),
        );
      }
    } catch (err) {
      console.warn(`Couldn't list Claude models: ${err instanceof Error ? err.message : err}`);
    } finally {
      q.close();
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Whether a model can show summarised adaptive thinking. Unknown models are assumed to. */
export function supportsAdaptiveThinking(model: string | null): boolean {
  if (!model) return true;
  const base = model.replace(/\[1m\]$/, '');
  const info = load()?.models.find((m) => m.value === model || m.value === base || m.resolvedModel === base);
  return info?.supportsAdaptiveThinking !== false;
}

export function modelOptions(): ModelOption[] {
  const cached = load();
  return cached ? toOptions(cached.models) : FALLBACK;
}

/** What a run with no model of its own last ran with: the latest init event of such a run. */
export function defaultModel(): string | null {
  const row = db
    .prepare(
      `SELECT json_extract(events.data, '$.model') AS model FROM events JOIN runs ON runs.id = events.run_id
       WHERE events.type = 'init' AND runs.model IS NULL ORDER BY events.rowid DESC LIMIT 1`,
    )
    .get() as { model: string | null } | undefined;
  return row?.model ?? null;
}
