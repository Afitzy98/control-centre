import { useEffect, useState } from 'react';
import { api } from './api';

// The models Claude Code offers (from /api/models, fetched once per page load) and how to
// name any model id an init event reports.

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelOption {
  value: string;
  label: string;
  description: string;
  efforts: Effort[];
  group: 'main' | 'other';
}

export interface ModelList {
  models: ModelOption[];
  /** What a run with no model of its own last ran with, e.g. "claude-opus-5-5[1m]". */
  defaultModel: string | null;
}

export const EFFORT_LABEL: Record<Effort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

let cache: ModelList | null = null;
let pending: Promise<ModelList> | null = null;
const listeners = new Set<(list: ModelList) => void>();

function load(): Promise<ModelList> {
  pending ??= api<ModelList>('/models').then(
    (list) => {
      cache = list;
      listeners.forEach((l) => l(list));
      return list;
    },
    (err) => {
      pending = null;
      throw err;
    },
  );
  return pending;
}

export function useModels(): ModelList | null {
  const [list, setList] = useState(cache);
  useEffect(() => {
    listeners.add(setList);
    // The list may have arrived between this render and now.
    if (cache) setList(cache);
    else load().catch(() => {});
    return () => void listeners.delete(setList);
  }, []);
  return list;
}

/** "claude-opus-5-5[1m]" → "Opus 5.5 1M", "opus" → its label, anything else as it is. */
export function modelName(id: string | null | undefined, list?: ModelList | null): string {
  if (!id) return 'Default';
  const known = list?.models.find((m) => m.value === id);
  if (known) return known.label.replace(' · 1M context', ' 1M');
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id);
  if (!m) return id;
  const [, family, major, minor, long] = m;
  return `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}${long ? ' 1M' : ''}`;
}

/** The label for "no model chosen": Default, and what that runs today when known. */
export function defaultLabel(list?: ModelList | null): string {
  return list?.defaultModel ? `Default · ${modelName(list.defaultModel, list)}` : 'Default';
}

/** Why fast mode didn't apply, as Claude Code reports it (fast_mode_disabled_reason). */
export const FAST_REASON: Record<string, string> = {
  free: 'not on your plan',
  preference: 'turned off in Claude Code',
  extra_usage_disabled: 'extra usage disabled',
  network_error: "couldn't check",
  unknown: 'reason unknown',
  not_first_party: 'not offered by this provider',
  disabled_by_env: 'turned off by an environment variable',
  model_not_allowed: 'not available for this model',
  sdk_opt_in_required: 'not requested',
  pending: 'still being checked',
};

export const FAST_HINT = 'Faster output from Opus. Costs more, and may use extra usage.';
