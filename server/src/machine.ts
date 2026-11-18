import { readFileSync } from 'node:fs';

/** Whether this is Linux inside WSL on Windows. */
export const isWsl = process.platform === 'linux' && /microsoft/i.test(safeRead('/proc/version'));

/** What to call the computer the app runs on, in copy: "This Mac", "This PC". */
export const MACHINE = process.platform === 'darwin' ? 'Mac' : isWsl || process.platform === 'win32' ? 'PC' : 'computer';

function safeRead(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
