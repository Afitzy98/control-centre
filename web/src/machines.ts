import { usePolled } from './api';
import type { Machine } from './types';

// The computers agents can run on (/api/machines), this one first, with whether each is online.
// Checked every 30 s while a composer shows them.

let chatMachine = 'local';

/** The machine the open chat runs on: dictation and calls in it are heard there too. */
export function setChatMachine(id: string) {
  chatMachine = id;
}

/** `?machine=` for the voice endpoints, empty for this computer. */
export const voiceQuery = () => (chatMachine === 'local' ? '' : `?machine=${encodeURIComponent(chatMachine)}`);

export function useMachines(): Machine[] | null {
  return usePolled<Machine[]>('/machines', 30_000).data;
}
