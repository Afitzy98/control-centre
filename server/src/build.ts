import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { APP_ROOT, config } from './config.js';

// A deploy rebuilds dist/ in place, but this server keeps running the old build until no agent is
// working. So the UI is served from a copy of dist/web taken at startup, never from dist/web
// itself: a new UI only appears once the server it was built with is the one answering.

const SNAPSHOTS = path.join(config.dataDir, 'web');
const KEEP = 3; // the current one and two before it, for pages still open on an older build

function files(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? files(full, base) : [path.relative(base, full)];
    })
    .sort();
}

function hashInto(hash: ReturnType<typeof createHash>, dir: string, label: string): void {
  for (const file of files(dir)) {
    hash.update(`${label}/${file}\0`);
    hash.update(readFileSync(path.join(dir, file)));
  }
}

function snapshot(): { id: string; webDir: string | null } {
  // Copy first, then hash the copy and the server code, so a deploy writing to dist/ meanwhile
  // can't give the snapshot an id that belongs to other files.
  const hash = createHash('sha256');
  hashInto(hash, path.join(APP_ROOT, 'dist', 'server'), 'server');
  if (!existsSync(config.webDir)) return { id: hash.digest('hex').slice(0, 12), webDir: null };
  try {
    mkdirSync(SNAPSHOTS, { recursive: true });
    const tmp = path.join(SNAPSHOTS, `.tmp-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    cpSync(config.webDir, tmp, { recursive: true });
    hashInto(hash, tmp, 'web');
    const id = hash.digest('hex').slice(0, 12);
    const dir = path.join(SNAPSHOTS, id);
    if (existsSync(dir)) rmSync(tmp, { recursive: true, force: true });
    else renameSync(tmp, dir);
    const now = new Date();
    utimesSync(dir, now, now);
    prune(id);
    return { id, webDir: dir };
  } catch (err) {
    console.error(`Couldn't copy the web UI, serving it from dist/web: ${(err as Error).message}`);
    hashInto(hash, config.webDir, 'web');
    return { id: hash.digest('hex').slice(0, 12), webDir: config.webDir };
  }
}

/** Keeps the newest few copies, and drops any a server left half made when it stopped mid-copy. */
function prune(current: string): void {
  const entries = readdirSync(SNAPSHOTS, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== current);
  const older = entries
    .filter((e) => !e.name.startsWith('.tmp-'))
    .map((e) => ({ name: e.name, at: statSync(path.join(SNAPSHOTS, e.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(KEEP - 1);
  const halfMade = entries.filter((e) => e.name.startsWith('.tmp-'));
  for (const { name } of [...older, ...halfMade]) rmSync(path.join(SNAPSHOTS, name), { recursive: true, force: true });
}

/** The build this server runs: an id from the hash of its code and UI, and the UI's copy (null if not built). */
export const build = snapshot();
