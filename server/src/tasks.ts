import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { db } from './db.js';
import { ValidationError, type Project } from './projects.js';

const execFileAsync = promisify(execFile);

/**
 * Tasks: pending work, per project. A project whose repo is on GitHub keeps its tasks as the
 * repo's issues, read and written through the `gh` CLI (logged in on this Mac); any other
 * project keeps them in the `tasks` table. A task is named by its project and a ref: the
 * issue number ("12") or "l" and the local id ("l5").
 */

export type TaskState = 'open' | 'closed';

export interface Task {
  projectId: string;
  ref: string;
  source: 'github' | 'local';
  /** The issue number, for a GitHub task. */
  number: number | null;
  /** owner/name, for a GitHub task. */
  repo: string | null;
  title: string;
  body: string;
  state: TaskState;
  labels: string[];
  url: string | null;
  author: string | null;
  comments: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  /** Chats started from it, newest first, with their latest run's status. */
  chats: { id: string; status: string }[];
}

export interface TaskComment {
  author: string | null;
  body: string;
  createdAt: number;
  url: string | null;
}

/** Where a project's tasks live, and why they couldn't be read if they couldn't. */
export interface TaskSource {
  projectId: string;
  repo: string | null;
  error?: string;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',
    state      TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, state);

  CREATE TABLE IF NOT EXISTS task_chats (
    chat_id    TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    ref        TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_chats_task ON task_chats(project_id, ref);
`);

// --- Which GitHub repo a project is -------------------------------------------------

const repoCache = new Map<string, { at: number; repo: string | null }>();
const REPO_TTL = 5 * 60_000;

/** owner/name from a github.com remote URL (https or ssh), else null. */
export function parseGitHubRemote(url: string): string | null {
  const m = url.trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The project's GitHub repo, from its origin remote (or the first remote on github.com). */
async function repoOf(project: Project): Promise<string | null> {
  const cached = repoCache.get(project.path);
  if (cached && Date.now() - cached.at < REPO_TTL) return cached.repo;
  let repo: string | null = null;
  if (existsSync(path.join(project.path, '.git'))) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', project.path, 'remote', '-v'], { timeout: 3000 });
      const remotes = stdout
        .split('\n')
        .map((line) => line.split(/\s+/))
        .filter(([name, url]) => name && url);
      const origin = remotes.find(([name]) => name === 'origin');
      repo = (origin && parseGitHubRemote(origin[1])) ?? remotes.map(([, url]) => parseGitHubRemote(url)).find(Boolean) ?? null;
    } catch {
      repo = null;
    }
  }
  repoCache.set(project.path, { at: Date.now(), repo });
  return repo;
}

// --- GitHub through gh ----------------------------------------------------------------

async function gh(args: string[], input?: Record<string, string>): Promise<any> {
  const fields = Object.entries(input ?? {}).flatMap(([k, v]) => ['-f', `${k}=${v}`]);
  try {
    const { stdout } = await execFileAsync('gh', ['api', ...args, ...fields], {
      timeout: 15_000,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    });
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (e.code === 'ENOENT') throw new ValidationError('The GitHub CLI (gh) is not installed on this Mac');
    const message = (() => {
      try {
        return JSON.parse(e.stdout ?? '').message as string;
      } catch {
        return (e.stderr ?? '').trim().split('\n')[0] || e.message;
      }
    })();
    throw new ValidationError(`GitHub: ${message}`);
  }
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

function fromIssue(projectId: string, repo: string, issue: any): Task {
  return {
    projectId,
    ref: String(issue.number),
    source: 'github',
    number: issue.number,
    repo,
    title: issue.title ?? '',
    body: issue.body ?? '',
    state: issue.state === 'closed' ? 'closed' : 'open',
    labels: (issue.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
    url: issue.html_url ?? null,
    author: issue.user?.login ?? null,
    comments: issue.comments ?? 0,
    createdAt: time(issue.created_at) ?? 0,
    updatedAt: time(issue.updated_at) ?? 0,
    closedAt: time(issue.closed_at),
    chats: [],
  };
}

/**
 * Issue lists, per repo and state. A reading is fresh for FRESH ms; after that it's still served
 * at once while a new one is fetched, so the list never waits on GitHub once it has loaded.
 */
const FRESH = 30_000;
const listCache = new Map<string, { at: number; tasks: Task[]; error?: string; pending?: Promise<void> }>();
const cacheKey = (repo: string, state: TaskState) => `${repo}|${state}`;

async function fetchIssues(projectId: string, repo: string, state: TaskState): Promise<void> {
  const key = cacheKey(repo, state);
  const query = state === 'open' ? 'state=open&per_page=100' : 'state=closed&sort=updated&per_page=50';
  try {
    const issues = (await gh([`repos/${repo}/issues?${query}`])) as any[];
    const tasks = issues.filter((i) => !i.pull_request).map((i) => fromIssue(projectId, repo, i));
    listCache.set(key, { at: Date.now(), tasks });
  } catch (err) {
    const prev = listCache.get(key);
    listCache.set(key, { at: Date.now(), tasks: prev?.tasks ?? [], error: (err as Error).message });
  }
}

async function githubTasks(projectId: string, repo: string, state: TaskState): Promise<{ tasks: Task[]; error?: string }> {
  const key = cacheKey(repo, state);
  let entry = listCache.get(key);
  // Never read yet (or only just started being read, for a count): wait for it.
  if (!entry || !entry.at) {
    await (entry?.pending ?? fetchIssues(projectId, repo, state));
    entry = listCache.get(key)!;
  } else if (Date.now() - entry.at > FRESH && !entry.pending) {
    entry.pending = fetchIssues(projectId, repo, state);
  }
  return { tasks: entry.tasks, error: entry.error };
}

/** After a change: the task in its new state, in the lists that should show it. */
function remember(task: Task): void {
  if (!task.repo) return;
  for (const state of ['open', 'closed'] as const) {
    const entry = listCache.get(cacheKey(task.repo, state));
    if (!entry) continue;
    entry.tasks = entry.tasks.filter((t) => t.ref !== task.ref);
    if (task.state === state) entry.tasks.unshift(task);
  }
}

// --- Local tasks ----------------------------------------------------------------------

interface LocalRow {
  id: number;
  project_id: string;
  title: string;
  body: string;
  state: TaskState;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

const fromRow = (row: LocalRow): Task => ({
  projectId: row.project_id,
  ref: `l${row.id}`,
  source: 'local',
  number: null,
  repo: null,
  title: row.title,
  body: row.body,
  state: row.state,
  labels: [],
  url: null,
  author: null,
  comments: 0,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  closedAt: row.closed_at,
  chats: [],
});

const localId = (ref: string) => (/^l\d+$/.test(ref) ? Number(ref.slice(1)) : null);

function localTasks(projectId: string, state: TaskState): Task[] {
  const order = state === 'open' ? 'created_at DESC' : 'closed_at DESC LIMIT 50';
  return (db.prepare(`SELECT * FROM tasks WHERE project_id = ? AND state = ? ORDER BY ${order}`).all(projectId, state) as unknown as LocalRow[]).map(
    fromRow,
  );
}

function localTask(projectId: string, ref: string): Task | null {
  const id = localId(ref);
  const row = id === null ? undefined : (db.prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?').get(id, projectId) as unknown as LocalRow | undefined);
  return row ? fromRow(row) : null;
}

// --- Chats started from a task --------------------------------------------------------

function withChats(tasks: Task[]): Task[] {
  if (!tasks.length) return tasks;
  const rows = db
    .prepare(
      `SELECT tc.project_id, tc.ref, tc.chat_id AS id,
         (SELECT status FROM runs WHERE chat_id = tc.chat_id ORDER BY created_at DESC LIMIT 1) AS status
       FROM task_chats tc WHERE EXISTS (SELECT 1 FROM runs WHERE chat_id = tc.chat_id)
       ORDER BY tc.created_at DESC`,
    )
    .all() as { project_id: string; ref: string; id: string; status: string }[];
  const byTask = new Map<string, { id: string; status: string }[]>();
  for (const row of rows) {
    const key = `${row.project_id}/${row.ref}`;
    byTask.set(key, [...(byTask.get(key) ?? []), { id: row.id, status: row.status }]);
  }
  return tasks.map((t) => ({ ...t, chats: byTask.get(`${t.projectId}/${t.ref}`) ?? [] }));
}

export function linkChat(chatId: string, projectId: string, ref: string): void {
  db.prepare('INSERT OR REPLACE INTO task_chats (chat_id, project_id, ref, created_at) VALUES (?, ?, ?, ?)').run(chatId, projectId, ref, Date.now());
}

/** The task a chat was started from, if it was. */
export function chatTask(chatId: string): { projectId: string; ref: string } | null {
  const row = db.prepare('SELECT project_id, ref FROM task_chats WHERE chat_id = ?').get(chatId) as { project_id: string; ref: string } | undefined;
  return row ? { projectId: row.project_id, ref: row.ref } : null;
}

// --- The API --------------------------------------------------------------------------

/** Every task in these projects in one state, newest first, and where each project's come from. */
export async function listTasks(projects: Project[], state: TaskState): Promise<{ tasks: Task[]; sources: TaskSource[] }> {
  const parts = await Promise.all(
    projects.map(async (project) => {
      const repo = await repoOf(project);
      const local = localTasks(project.id, state);
      if (!repo) return { tasks: local, source: { projectId: project.id, repo } };
      const remote = await githubTasks(project.id, repo, state);
      return { tasks: [...remote.tasks, ...local], source: { projectId: project.id, repo, error: remote.error } };
    }),
  );
  const at = (t: Task) => (state === 'open' ? t.createdAt : (t.closedAt ?? t.updatedAt));
  const tasks = parts.flatMap((p) => p.tasks).sort((a, b) => at(b) - at(a));
  return { tasks: withChats(tasks), sources: parts.map((p) => p.source) };
}

/** Open tasks per project from what's already been read, for counts: never waits on GitHub. */
export async function openCounts(projects: Project[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const local = db.prepare(`SELECT project_id, COUNT(*) AS n FROM tasks WHERE state = 'open' GROUP BY project_id`).all() as {
    project_id: string;
    n: number;
  }[];
  for (const row of local) counts[row.project_id] = row.n;
  await Promise.all(
    projects.map(async (project) => {
      const repo = await repoOf(project);
      if (!repo) return;
      const entry = listCache.get(cacheKey(repo, 'open'));
      if (!entry) {
        // Not read yet: start reading, and count it next time.
        listCache.set(cacheKey(repo, 'open'), { at: 0, tasks: [], pending: fetchIssues(project.id, repo, 'open') });
        return;
      }
      if (Date.now() - entry.at > FRESH && !entry.pending) entry.pending = fetchIssues(project.id, repo, 'open');
      counts[project.id] = (counts[project.id] ?? 0) + entry.tasks.length;
    }),
  );
  return counts;
}

/** One task, read fresh, with its comments. */
export async function getTask(project: Project, ref: string): Promise<Task & { commentList: TaskComment[] }> {
  if (localId(ref) !== null) {
    const task = localTask(project.id, ref);
    if (!task) throw new NotFound();
    return { ...withChats([task])[0], commentList: [] };
  }
  const repo = await repoOf(project);
  if (!repo || !/^\d+$/.test(ref)) throw new NotFound();
  const issue = await gh([`repos/${repo}/issues/${ref}`]).catch((err: Error) => {
    throw err.message === 'GitHub: Not Found' ? new NotFound() : err;
  });
  if (issue.pull_request) throw new NotFound();
  const task = fromIssue(project.id, repo, issue);
  remember(task);
  const comments = task.comments ? ((await gh([`repos/${repo}/issues/${ref}/comments?per_page=100`])) as any[]) : [];
  return {
    ...withChats([task])[0],
    commentList: comments.map((c) => ({ author: c.user?.login ?? null, body: c.body ?? '', createdAt: time(c.created_at) ?? 0, url: c.html_url ?? null })),
  };
}

export class NotFound extends Error {
  constructor() {
    super('Task not found');
  }
}

function cleanTitle(title: unknown): string {
  if (typeof title !== 'string' || !title.trim()) throw new ValidationError('A task needs a title');
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean.length > 256) throw new ValidationError('Keep the title under 256 characters');
  return clean;
}

function cleanBody(body: unknown): string {
  if (body === undefined || body === null) return '';
  if (typeof body !== 'string') throw new ValidationError('body must be a string');
  if (body.length > 60_000) throw new ValidationError('The description is too long');
  return body.trim();
}

/** A new task: an issue in the project's GitHub repo, or kept here when it has none. */
export async function createTask(project: Project, input: { title?: unknown; body?: unknown }): Promise<Task> {
  const title = cleanTitle(input.title);
  const body = cleanBody(input.body);
  const repo = await repoOf(project);
  if (repo) {
    const task = fromIssue(project.id, repo, await gh(['-X', 'POST', `repos/${repo}/issues`], { title, body }));
    remember(task);
    return task;
  }
  const now = Date.now();
  const { lastInsertRowid } = db
    .prepare('INSERT INTO tasks (project_id, title, body, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(project.id, title, body, 'open', now, now);
  return localTask(project.id, `l${lastInsertRowid}`)!;
}

/** Changes a task's title, description or state (done is closed, as GitHub has it). */
export async function updateTask(project: Project, ref: string, patch: { title?: unknown; body?: unknown; state?: unknown }): Promise<Task> {
  if (patch.state !== undefined && patch.state !== 'open' && patch.state !== 'closed') throw new ValidationError('state must be open or closed');
  const fields: Record<string, string> = {};
  if (patch.title !== undefined) fields.title = cleanTitle(patch.title);
  if (patch.body !== undefined) fields.body = cleanBody(patch.body);
  if (patch.state !== undefined) fields.state = patch.state as string;

  if (localId(ref) !== null) {
    const current = localTask(project.id, ref);
    if (!current) throw new NotFound();
    const now = Date.now();
    const state = (fields.state as TaskState | undefined) ?? current.state;
    const closedAt = state === 'closed' ? (current.state === 'closed' ? current.closedAt : now) : null;
    db.prepare('UPDATE tasks SET title = ?, body = ?, state = ?, updated_at = ?, closed_at = ? WHERE id = ?').run(
      fields.title ?? current.title,
      fields.body ?? current.body,
      state,
      now,
      closedAt,
      localId(ref),
    );
    return withChats([localTask(project.id, ref)!])[0];
  }
  const repo = await repoOf(project);
  if (!repo || !/^\d+$/.test(ref)) throw new NotFound();
  if (fields.state === 'closed') fields.state_reason = 'completed';
  const task = fromIssue(project.id, repo, await gh(['-X', 'PATCH', `repos/${repo}/issues/${ref}`], fields));
  remember(task);
  return withChats([task])[0];
}

/** Deletes a local task. A GitHub issue can only be closed from here. */
export function deleteTask(project: Project, ref: string): void {
  const id = localId(ref);
  if (id === null) throw new ValidationError('A GitHub issue can be closed, not deleted');
  if (!localTask(project.id, ref)) throw new NotFound();
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  db.prepare('DELETE FROM task_chats WHERE project_id = ? AND ref = ?').run(project.id, ref);
}

/**
 * What an agent started from a task is told about it, ahead of the first message. Only the agent
 * sees it; the chat shows what you wrote.
 */
export function taskNote(task: Task & { commentList?: TaskComment[] }): string {
  const lines = ['<task>'];
  if (task.source === 'github') {
    lines.push(
      `The user started this chat from a task in their list: GitHub issue #${task.number} in ${task.repo} (${task.url}).`,
      `Title: ${task.title}`,
    );
    if (task.labels.length) lines.push(`Labels: ${task.labels.join(', ')}`);
  } else {
    lines.push('The user started this chat from a task in their list (kept in the control centre, not on GitHub).', `Title: ${task.title}`);
  }
  lines.push('', task.body || '(No description.)');
  const comments = (task.commentList ?? []).slice(-10);
  if (comments.length) {
    lines.push('', 'Latest comments:');
    for (const c of comments) lines.push(`- ${c.author ?? 'someone'}: ${c.body.length > 2000 ? `${c.body.slice(0, 2000)}…` : c.body}`);
  }
  lines.push(
    '',
    task.source === 'github'
      ? `When you commit work that completes it, put "Fixes #${task.number}" in the commit message so the issue closes when it's pushed. If the work turns up more to do later, offer to file it as a new issue with gh.`
      : 'When you finish, say plainly whether the task is done, so the user can tick it off.',
    '</task>',
  );
  return lines.join('\n');
}
