import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isAccount } from './accounts.js';
import { config, expandHome } from './config.js';
import { db } from './db.js';
import { checkIconPath, findIcon } from './icons.js';
import { MACHINE } from './machine.js';

const execFileAsync = promisify(execFile);

/**
 * Permission profiles decide what an agent may do without asking you.
 *  - auto:     Claude Code's classifier approves or refuses each call, and asks you when unsure. Default.
 *  - full:     everything runs with no checks (bypassPermissions).
 *  - edits:    file edits are auto-approved; commands wait for approval.
 *  - ask:      reads run freely; every edit and command waits for approval.
 *  - readonly: read and search only; anything else is refused without prompting.
 */
export const PROFILES = ['auto', 'full', 'edits', 'ask', 'readonly'] as const;
export type Profile = (typeof PROFILES)[number];
if (!PROFILES.includes(config.defaultProfile as Profile)) {
  throw new Error(`DEFAULT_PROFILE must be one of ${PROFILES.join(', ')} (got "${config.defaultProfile}")`);
}
export const DEFAULT_PROFILE = config.defaultProfile as Profile;

// macOS folders that aren't projects, and that a background process can't read without prompting.
const SKIP_FOLDERS = new Set(['Applications', 'Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures', 'Public']);

export interface Project {
  id: string;
  name: string;
  path: string;
  description: string;
  profile: Profile;
  model: string | null;
  /** Path to a logo image; '' for none, null until one has been looked for. */
  icon: string | null;
  /** The Claude Code login its runs use: '' for the Mac's own, else a token account's id. */
  account: string;
  created_at: number;
  updated_at: number;
}

export interface ProjectStatus {
  exists: boolean;
  aiReady: boolean; // has CLAUDE.md or .claude/
  git: { branch: string; changes: number } | null;
}

export class ValidationError extends Error {}

function validateDir(rawPath: string): string {
  const resolved = path.resolve(expandHome(rawPath.trim()));
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new ValidationError(`Not a folder: ${resolved}`);
  }
  return resolved;
}

function validateAccount(account: unknown): string {
  if (account === undefined || account === null) return '';
  if (typeof account !== 'string' || !isAccount(account)) throw new ValidationError(`Unknown account: ${account}`);
  return account;
}

function validateProfile(profile: unknown): Profile {
  if (profile === undefined || profile === null || profile === '') return DEFAULT_PROFILE;
  if (!PROFILES.includes(profile as Profile)) throw new ValidationError(`Unknown profile: ${profile}`);
  return profile as Profile;
}

export function listProjects(): Project[] {
  return db.prepare('SELECT * FROM projects ORDER BY name COLLATE NOCASE').all() as unknown as Project[];
}

export function getProject(id: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as unknown as Project | undefined;
}

export function createProject(input: {
  path: string;
  name?: string;
  description?: string;
  profile?: Profile;
  model?: string | null;
  account?: string;
}): Project {
  const dir = validateDir(input.path);
  if (db.prepare('SELECT 1 FROM projects WHERE path = ?').get(dir)) {
    throw new ValidationError('That folder is already a project');
  }
  const now = Date.now();
  const project: Project = {
    id: randomUUID(),
    name: input.name?.trim() || path.basename(dir),
    path: dir,
    description: input.description?.trim() ?? '',
    profile: validateProfile(input.profile),
    model: input.model?.trim() || null,
    icon: null,
    account: validateAccount(input.account),
    created_at: now,
    updated_at: now,
  };
  project.icon = findIcon(project);
  db.prepare(
    `INSERT INTO projects (id, name, path, description, profile, model, icon, account, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(project.id, project.name, project.path, project.description, project.profile, project.model, project.icon, project.account, now, now);
  return project;
}

export function updateProject(
  id: string,
  patch: Partial<Pick<Project, 'name' | 'description' | 'profile' | 'model' | 'account'> & { icon: string }>,
): Project {
  const current = getProject(id);
  if (!current) throw new ValidationError('Project not found');
  let icon = current.icon;
  if (typeof patch.icon === 'string') {
    const checked = checkIconPath(patch.icon);
    if (!checked.ok) throw new ValidationError(checked.error);
    icon = checked.path;
  }
  const next: Project = {
    ...current,
    name: patch.name?.trim() || current.name,
    description: patch.description !== undefined ? patch.description.trim() : current.description,
    profile: patch.profile !== undefined ? validateProfile(patch.profile) : current.profile,
    model: patch.model !== undefined ? patch.model?.trim() || null : current.model,
    account: patch.account !== undefined ? validateAccount(patch.account) : current.account,
    icon,
    updated_at: Date.now(),
  };
  db.prepare(
    'UPDATE projects SET name = ?, description = ?, profile = ?, model = ?, icon = ?, account = ?, updated_at = ? WHERE id = ?',
  ).run(next.name, next.description, next.profile, next.model, next.icon, next.account, next.updated_at, id);
  return next;
}

/** Projects that have never had an icon looked for get one now, if there is one to find. */
export function fillMissingIcons(): void {
  const set = db.prepare('UPDATE projects SET icon = ?, updated_at = ? WHERE id = ?');
  for (const project of listProjects().filter((p) => p.icon === null)) {
    const icon = findIcon(project);
    if (icon) set.run(icon, Date.now(), project.id);
  }
}

/** The home folder project, for chats that aren't about one repo and for checking things on the Mac. */
export const isGeneral = (project: Project) => project.path === homedir();

export function ensureGeneralProject(): void {
  if (db.prepare('SELECT 1 FROM projects WHERE path = ?').get(homedir())) return;
  createProject({ path: homedir(), name: 'General', description: `Any chat, or checking things on this ${MACHINE}.` });
}

export function deleteProject(id: string): void {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

function isAiReady(dir: string): boolean {
  return existsSync(path.join(dir, 'CLAUDE.md')) || existsSync(path.join(dir, '.claude'));
}

export async function projectStatus(dir: string): Promise<ProjectStatus> {
  if (!existsSync(dir)) return { exists: false, aiReady: false, git: null };
  let git: ProjectStatus['git'] = null;
  if (existsSync(path.join(dir, '.git'))) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', dir, 'status', '--porcelain', '--branch'], {
        timeout: 3000,
      });
      const [head = '', ...rest] = stdout.split('\n');
      const branch = head.replace(/^## (No commits yet on )?/, '').split('...')[0] || 'unknown';
      git = { branch, changes: rest.filter(Boolean).length };
    } catch {
      git = { branch: 'unknown', changes: 0 };
    }
  }
  return { exists: true, aiReady: isAiReady(dir), git };
}

/** Folders one level under each PROJECT_ROOT, for the "add project" picker. */
export function discoverFolders() {
  const known = new Set(listProjects().map((p) => p.path));
  return config.projectRoots.flatMap((root) => {
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules' && !SKIP_FOLDERS.has(d.name))
      .map((d) => {
        const full = path.join(root, d.name);
        return {
          name: d.name,
          path: full,
          root,
          aiReady: isAiReady(full),
          isGit: existsSync(path.join(full, '.git')),
          added: known.has(full),
        };
      })
      .sort((a, b) => Number(b.aiReady) - Number(a.aiReady) || a.name.localeCompare(b.name));
  });
}
