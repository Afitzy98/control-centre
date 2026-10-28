import { Check, ExternalLink, Pencil, RotateCcw, SquarePen } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, refreshAll, usePolled } from '../api';
import { ChatTrail, Group, Markdown, ProjectIcon, Skeleton, Spinner } from '../components';
import { Crumb, TopBar, useShell } from '../shell';
import { taskLabel } from '../Tasks';
import type { ChatSummary, Project, Task, TaskComment } from '../types';
import { timeAgo } from '../util';

type TaskDetail = Task & { commentList: TaskComment[] };

/** A task in full: what it says, its comments, and the chats started from it. */
export function TaskPage({ projectId, taskRef }: { projectId: string; taskRef: string }) {
  const { data, error } = usePolled<TaskDetail>(`/tasks/${projectId}/${taskRef}`, 60_000);
  const { data: project } = usePolled<Project>(`/projects/${projectId}`, 10_000);
  const { projects } = useShell();
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (data && !busy) setTask(data);
  }, [data]);

  const back = { href: `#/tasks/${projectId}`, label: 'Tasks' };
  const tile = projects?.find((p) => p.id === projectId) ?? project;

  if (!task) {
    return (
      <div className="page">
        <TopBar back={back} />
        <Crumb {...back} />
        {error ? <p className="error-text">{error}</p> : <Skeleton rows={2} />}
      </div>
    );
  }

  async function change(label: string, patch: Partial<Pick<Task, 'title' | 'body' | 'state'>>) {
    setBusy(label);
    setActionError(null);
    try {
      const next = await api<Task>(`/tasks/${projectId}/${taskRef}`, { method: 'PATCH', body: patch });
      setTask((prev) => prev && { ...prev, ...next });
      refreshAll();
      return true;
    } catch (e) {
      setActionError((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!window.confirm('Delete this task?')) return;
    setBusy('delete');
    try {
      await api(`/tasks/${projectId}/${taskRef}`, { method: 'DELETE' });
      refreshAll();
      window.location.replace(back.href);
    } catch (e) {
      setActionError((e as Error).message);
      setBusy(null);
    }
  }

  const done = task.state === 'closed';
  const chats = (project?.chats ?? []).filter((c) => task.chats.some((t) => t.id === c.id));
  const facts = [
    done ? `Done ${timeAgo(task.closedAt ?? task.updatedAt)}` : 'Open',
    ...task.labels,
    task.author && `by ${task.author}`,
    `opened ${timeAgo(task.createdAt)}`,
  ].filter(Boolean) as string[];
  const projectName = tile ? (tile.general ? 'General' : tile.name) : '';

  return (
    <div className="page task-page">
      <TopBar back={back} title={taskLabel(task) ?? 'Task'} subtitle={projectName} />
      <Crumb {...back} />

      <a href={`#/p/${projectId}`} className="task-kicker">
        {tile && <ProjectIcon project={tile} size={22} />}
        <span>{projectName}</span>
        {taskLabel(task) && <span className="task-kicker-ref">· {taskLabel(task)}</span>}
      </a>

      {editing ? (
        <TaskEditor
          task={task}
          busy={busy === 'save'}
          onCancel={() => setEditing(false)}
          onSave={async (title, body) => {
            if (await change('save', { title, body })) setEditing(false);
          }}
        />
      ) : (
        <>
          <h1 className={`task-h1 ${done ? 'done' : ''}`}>{task.title}</h1>
          <p className="facts-line">
            {facts.map((f, i) => (
              <span key={i} className={i === 0 ? (done ? 'fact-done' : 'fact-open') : undefined}>
                {f}
              </span>
            ))}
          </p>

          <div className="task-actions">
            {!done && (
              <a href={`#/p/${projectId}/new/${taskRef}`} className="btn btn-primary">
                <SquarePen size={18} /> {task.chats.length ? 'New chat' : 'Start a chat'}
              </a>
            )}
            <button
              type="button"
              className="btn btn-ghost"
              disabled={Boolean(busy)}
              onClick={() => change('state', { state: done ? 'open' : 'closed' })}
            >
              {busy === 'state' ? <Spinner size={18} /> : done ? <RotateCcw size={18} /> : <Check size={18} />}
              {done ? 'Reopen' : 'Mark done'}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(true)} disabled={Boolean(busy)}>
              <Pencil size={17} /> Edit
            </button>
            {task.url && (
              <a href={task.url} target="_blank" rel="noreferrer" className="btn btn-ghost">
                <ExternalLink size={17} /> GitHub
              </a>
            )}
          </div>
          {actionError && <p className="error-text">{actionError}</p>}

          <div className="task-body">
            {task.body ? <Markdown text={task.body} /> : <p className="muted">No description.</p>}
          </div>
        </>
      )}

      {chats.length > 0 && (
        <Group title="Chats">
          {chats.map((c) => (
            <TaskChat key={c.id} chat={c} />
          ))}
        </Group>
      )}

      {task.commentList.length > 0 && (
        <Group title={`Comments · ${task.commentList.length}`}>
          {task.commentList.map((c, i) => (
            <div key={i} className="task-comment">
              <p className="task-comment-head">
                <span>{c.author ?? 'Someone'}</span>
                <span>{timeAgo(c.createdAt)}</span>
              </p>
              <Markdown text={c.body} />
            </div>
          ))}
        </Group>
      )}

      {task.source === 'local' && !editing && (
        <button type="button" className="btn btn-quiet-danger task-delete" onClick={remove} disabled={Boolean(busy)}>
          Delete task
        </button>
      )}
    </div>
  );
}

function TaskChat({ chat: c }: { chat: ChatSummary }) {
  return (
    <a href={`#/c/${c.id}`} className="cell flat chat-cell">
      <div className="cell-body">
        <p className="cell-title clamp-2">{c.title}</p>
        <p className="cell-line cell-meta">
          <span className="one-line">{c.preview ?? (c.status === 'running' ? 'Working…' : '')}</span>
          <span className="cell-time">{timeAgo(c.updated_at)}</span>
        </p>
      </div>
      <div className="cell-trail">
        <ChatTrail status={c.status} />
      </div>
    </a>
  );
}

function TaskEditor({
  task,
  busy,
  onSave,
  onCancel,
}: {
  task: Task;
  busy: boolean;
  onSave: (title: string, body: string) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [body, setBody] = useState(task.body);
  return (
    <form
      className="group-body task-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) onSave(title.trim(), body);
      }}
    >
      <label className="form-cell stacked">
        <span>Title</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={256} autoFocus />
      </label>
      <label className="form-cell stacked">
        <span>Description</span>
        <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={8} placeholder="What needs doing, and anything an agent should know" />
      </label>
      <div className="form-actions">
        <span className="form-hint-inline">{task.source === 'github' ? 'Saved to the issue on GitHub' : 'Markdown works'}</span>
        <div className="form-actions-right">
          <button type="button" className="btn btn-ghost btn-small" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary btn-small" disabled={busy || !title.trim()}>
            {busy ? <Spinner size={16} /> : null} Save
          </button>
        </div>
      </div>
    </form>
  );
}
