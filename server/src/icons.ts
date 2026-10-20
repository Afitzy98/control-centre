import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { config, expandHome } from './config.js';

// A project's logo: a path to an image file, shown in place of its monogram. It comes from
// DATA_DIR/icons/<slug>.svg if there is one (logos made for a project live there, not in its
// repo), else from the usual places in the repo, else none.

/** The only files served as icons, with their types. */
export const ICON_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

export const ICONS_DIR = path.join(config.dataDir, 'icons');

// Fixed places, in order, after branding/*logo*.
const KNOWN = ['public/favicon.svg', 'public/icon.svg', 'app/icon.svg', 'static/icon.svg'];
const SKIP = new Set(['node_modules', '.venv', 'venv', 'target', '.claude', '.git', 'dist', 'build', '__pycache__']);
const MAX_DEPTH = 4;
const MAX_DIRS = 1500;

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export const isIconFile = (p: string) => Boolean(ICON_TYPES[path.extname(p).toLowerCase()]) && isFile(p);

function list(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** A logo in the repo: branding/*logo*.svg or .png, the usual favicon spots, then any static/icon.svg a few levels down. */
export function detectIcon(dir: string): string | null {
  const branding = path.join(dir, 'branding');
  const logos = list(branding)
    .filter((e) => e.isFile() && /logo/i.test(e.name) && /\.(svg|png)$/i.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => Number(b.endsWith('.svg')) - Number(a.endsWith('.svg')) || a.localeCompare(b));
  if (logos.length) return path.join(branding, logos[0]);

  for (const rel of KNOWN) {
    const p = path.join(dir, rel);
    if (isFile(p)) return p;
  }

  // Breadth first, so the shallowest static/icon.svg wins; bounded so a big tree stays quick.
  let level = [dir];
  let seen = 0;
  for (let depth = 0; depth < MAX_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const d of level) {
      for (const e of list(d)) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) continue;
        const sub = path.join(d, e.name);
        if (e.name === 'static' && isFile(path.join(sub, 'icon.svg'))) return path.join(sub, 'icon.svg');
        if (++seen > MAX_DIRS) return null;
        next.push(sub);
      }
    }
    level = next;
  }
  return null;
}

/** The icon a project should start with. The home folder is never searched: General's logo lives in the icons folder. */
export function findIcon(project: { name: string; path: string }): string | null {
  const own = path.join(ICONS_DIR, `${slugify(project.name)}.svg`);
  if (isFile(own)) return own;
  if (project.path === homedir() || !existsSync(project.path)) return null;
  return detectIcon(project.path);
}

/** A path typed into settings: empty for none, else an existing image file of an allowed type. */
export function checkIconPath(raw: string): { ok: true; path: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: true, path: '' };
  const full = path.resolve(expandHome(value));
  if (!ICON_TYPES[path.extname(full).toLowerCase()]) {
    return { ok: false, error: 'The icon must be an .svg, .png, .jpg, .webp or .ico file' };
  }
  if (!isFile(full)) return { ok: false, error: `No file at ${full}` };
  return { ok: true, path: full };
}
