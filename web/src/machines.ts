import { usePolled } from './api';
import type { Machine } from './types';

// The computers agents can run on (/api/machines), this one first, with whether each is online.
// Checked every 30 s while a composer shows them.

export function useMachines(): Machine[] | null {
  return usePolled<Machine[]>('/machines', 30_000).data;
}
