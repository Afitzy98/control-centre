import { Check, MessageSquare, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, refreshAll, usePolled } from './api';
import { ProjectIcon, SelectPill, Spinner } from './components';
import type { Project, Task, TaskList, TaskState } from './types';
import { timeAgo } from './util';

// Tasks: each project's GitHub issues, or tasks kept here for a project without a GitHub repo.
// Shared by the tasks screen, the project screen and the sidebar.

export const taskKey = (t: Pick<Task, 'projectId' | 'ref'>) => `${t.projectId}/${t.ref}`;
export const taskHref = (t: Pick<Task, 'projectId' | 'ref'>) => `#/t/${t.projectId}/${t.ref}`;
/** How a task is named in a line: its issue number, or nothing for one kept here. */
export const taskLabel = (t: Pick<Task, 'number'>) => (t.number ? `#${t.number}` : null);

/** Open tasks per project, from what the server has already read. */
export function useTaskCounts() {
  return usePolled<Record<string, number>>('/tasks/counts', 30_000).data;
}

/**
 * A list of tasks that keeps what you just changed in place: tick a task off and it stays where
 * it was, ticked, until you leave the list, as in a to-do app; one you add goes to the top.
 */
export function useTaskList(projectId: string | null, state: TaskState) {
  const path = `/tasks?state=${state}${projectId ? `&projectId=${projectId}` : ''}`;
  const { data, error } = usePolled<TaskList>(path, 30_000);
  const [touched, setTouched] = useState<ReadonlyMap<string, { task: Task; at: number }>>(new Map());
  useEffect(() => setTouched(new Map()), [path]);

  const sortAt = (t: Task) => (state === 'open' ? t.createdAt : (t.closedAt ?? t.updatedAt));
  const tasks = useMemo(() => {
    if (!data) return null;
    const rows = data.tasks.filter((t) => !touched.has(taskKey(t))).map((task) => ({ task, at: sortAt(task) }));
    return [...rows, ...touched.values()].sort((a, b) => b.at - a.at).map((r) => r.task);
  }, [data, touched]);

  const keep = (task: Task) =>
    setTouched((prev) => new Map(prev).set(taskKey(task), { task, at: prev.get(taskKey(task))?.at ?? sortAt(task) }));

  /** Ticks a task off, or back on. */
  async function toggle(task: Task) {
    const next: TaskState = task.state === 'open' ? 'closed' : 'open';
    keep({ ...task, state: next });
    try {
      keep(await api<Task>(`/tasks/${task.projectId}/${task.ref}`, { method: 'PATCH', body: { state: next } }));
      refreshAll();
    } catch (e) {
      keep(task);
      throw e;
    }
  }

  /** Adds a task: the newest, so at the top. */
  async function add(projectId: string, title: string) {
    const task = await api<Task>('/tasks', { body: { projectId, title } });
    keep(task);
    refreshAll();
    return task;
  }

  return { tasks, sources: data?.sources ?? null, error, toggle, add };
}

/** A task in a list: the circle ticks it off, the rest opens it. */
export function TaskRow({
  task,
  project,
  onToggle,
}: {
  task: Task;
  /** Shown beside the task when the list mixes projects. */
  project?: Project;
  onToggle: (task: Task) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const done = task.state === 'closed';
  const working = task.chats.some((c) => c.status === 'running');
  const waiting = task.chats.some((c) => c.status === 'waiting');
  const meta = [project && (project.general ? 'General' : project.name), taskLabel(task), ...task.labels.slice(0, 3)].filter(Boolean);

  async function toggle() {
    setError(null);
    try {
      await onToggle(task);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className={`task-row ${done ? 'done' : ''}`}>
      <button
        type="button"
        className="task-check"
        onClick={toggle}
        aria-pressed={done}
        aria-label={done ? `Mark “${task.title}” as not done` : `Mark “${task.title}” as done`}
      >
        <span className="task-circle">{done && <Check size={14} strokeWidth={3} />}</span>
      </button>
      <a href={taskHref(task)} className="task-main">
        <p className="task-title clamp-2">{task.title}</p>
        <p className="task-meta">
          {meta.map((m, i) => (
            <span key={i} className={i === 0 && project ? 'task-project' : task.labels.includes(m as string) ? 'task-tag' : undefined}>
              {m}
            </span>
          ))}
          <span>{timeAgo(done ? (task.closedAt ?? task.updatedAt) : task.createdAt)}</span>
          {task.comments > 0 && (
            <span className="task-count" aria-label={`${task.comments} comments`}>
              <MessageSquare size={12} strokeWidth={2.4} /> {task.comments}
            </span>
          )}
          {task.chats.length > 0 && !working && !waiting && <span>{task.chats.length === 1 ? '1 chat' : `${task.chats.length} chats`}</span>}
          {working && <Spinner size={13} className="task-live" label="An agent is working on it" />}
          {waiting && <span className="side-dot" aria-label="An agent needs you" />}
        </p>
        {error && <p className="error-text">{error}</p>}
      </a>
    </div>
  );
}

const LAST_PROJECT = 'cc:task-project';

/** The line at the top of a list for adding a task, to the project picked beside it. */
export function AddTask({
  projects,
  projectId,
  sources,
  onAdd,
}: {
  projects: Project[];
  /** Fixed to one project, or null to pick (the last one used is remembered). */
  projectId: string | null;
  sources: TaskList['sources'] | null;
  onAdd: (projectId: string, title: string) => Promise<unknown>;
}) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stored = localStorage.getItem(LAST_PROJECT);
  const [picked, setPicked] = useState(() => (projects.some((p) => p.id === stored) ? stored! : (projects.find((p) => !p.general) ?? projects[0])?.id));
  const target = projectId ?? picked;
  const repo = sources?.find((s) => s.projectId === target)?.repo;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || !target || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(target, title.trim());
      setTitle('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="task-add" onSubmit={submit}>
      <div className="task-add-field">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task"
          aria-label="New task"
          enterKeyHint="done"
          maxLength={256}
        />
        <button type="submit" className="task-add-btn" disabled={!title.trim() || busy} aria-label="Add task">
          {busy ? <Spinner size={18} /> : <Plus size={20} strokeWidth={2.4} />}
        </button>
      </div>
      <div className="task-add-foot">
        {!projectId && target && (
          <SelectPill
            label="Project"
            value={target}
            options={projects.map((p) => ({ value: p.id, label: p.general ? 'General' : p.name }))}
            onChange={(id) => {
              setPicked(id);
              localStorage.setItem(LAST_PROJECT, id);
            }}
            icon={<ProjectIcon project={projects.find((p) => p.id === target)!} size={18} />}
          />
        )}
        {sources && <span className="task-add-where">{repo ? `Adds an issue to ${repo}` : 'Kept here: this project has no GitHub repo'}</span>}
      </div>
      {error && <p className="error-text">{error}</p>}
    </form>
  );
}
