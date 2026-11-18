import { useEffect, useState } from 'react';
import { api } from './api';
import type { Meta } from './types';

// What to call the computer the app runs on, for copy like "a folder on your Mac": Mac, PC (WSL
// on Windows) or computer. Asked for once and shared; "Mac" until the answer comes.

let machine: string | null = null;
let asking: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function useMachine(): string {
  const [, rerender] = useState(0);
  useEffect(() => {
    const listener = () => rerender((n) => n + 1);
    listeners.add(listener);
    asking ??= api<Meta>('/meta')
      .then((meta) => {
        machine = meta.machine;
        listeners.forEach((l) => l());
      })
      .catch(() => {
        asking = null;
      });
    return () => void listeners.delete(listener);
  }, []);
  return machine ?? 'Mac';
}
