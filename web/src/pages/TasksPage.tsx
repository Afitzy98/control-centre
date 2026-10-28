import { ExternalLink, ListChecks, Search, X } from 'lucide-react';
import { useState } from 'react';
import { Empty, Group, PageTitle, Skeleton } from '../components';
import { Crumb, TopBar, useShell } from '../shell';
import { AddTask, TaskRow, taskLabel, useTaskCounts, useTaskList } from '../Tasks';
import type { Project, Task, TaskState } from '../types';

const byName = (a: Project, b: Project) => Number(b.general) - Number(a.general) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

/** Every project's tasks, or one project's: open or done, searchable, with a line to add one. */
export function TasksPage({ projectId }: { projectId: string | null }) {
  const { projects } = useShell();
  const [state, setState] = useState<TaskState>('open');
  const [query, setQuery] = useState('');
  const { tasks, sources, error, toggle, add } = useTaskList(projectId, state);
  const counts = useTaskCounts();
  const sorted = [...(projects ?? [])].sort(byName);
  const project = projectId ? projects?.find((p) => p.id === projectId) : null;
  const back = project ? { href: `#/p/${project.id}`, label: project.name } : { href: '#/', label: 'Overview' };

  const q = query.trim().toLowerCase();
  const shown = (tasks ?? []).filter(
    (t) => !q || `${t.title}\n${t.body}\n${taskLabel(t) ?? ''}\n${t.labels.join(' ')}`.toLowerCase().includes(q),
  );
  const total = Object.values(counts ?? {}).reduce((n, c) => n + c, 0);
  const openHere = projectId ? (counts?.[projectId] ?? 0) : total;
  const busyProjects = Object.values(counts ?? {}).filter(Boolean).length;
  const meta =
    counts &&
    (openHere === 0
      ? 'Nothing pending'
      : `${openHere} open${!projectId && busyProjects > 1 ? ` across ${busyProjects} projects` : ''}`);

  // With every project shown, tasks are grouped by project in the sidebar's order.
  const groups = projectId
    ? [{ project: project ?? undefined, tasks: shown }]
    : sorted.map((p) => ({ project: p, tasks: shown.filter((t) => t.projectId === p.id) })).filter((g) => g.tasks.length);
  const failed = sources?.filter((s) => s.error) ?? [];

  return (
    <div className="page tasks-page">
      <TopBar back={back} title="Tasks" subtitle={project ? project.name : undefined} />
      {project && <Crumb {...back} />}
      <PageTitle title="Tasks" meta={meta ?? ' '} />

      {projects && state === 'open' && <AddTask projects={sorted} projectId={projectId} sources={sources} onAdd={add} />}

      <div className="task-filters" role="toolbar" aria-label="Filter tasks">
        <div className="task-chips">
          <a href="#/tasks" className={`chip ${projectId ? '' : 'on'}`} aria-current={projectId ? undefined : 'true'}>
            All {total > 0 && <span className="chip-count">{total}</span>}
          </a>
          {sorted.map((p) => (
            <a
              key={p.id}
              href={`#/tasks/${p.id}`}
              className={`chip ${p.id === projectId ? 'on' : ''}`}
              aria-current={p.id === projectId ? 'true' : undefined}
            >
              {p.general ? 'General' : p.name}
              {(counts?.[p.id] ?? 0) > 0 && <span className="chip-count">{counts![p.id]}</span>}
            </a>
          ))}
        </div>
        <div className="task-tools">
          <div className="segmented seg-2" role="group" aria-label="Show">
            <button type="button" className={state === 'open' ? 'on' : ''} onClick={() => setState('open')} aria-pressed={state === 'open'}>
              Open
            </button>
            <button type="button" className={state === 'closed' ? 'on' : ''} onClick={() => setState('closed')} aria-pressed={state === 'closed'}>
              Done
            </button>
          </div>
          <label className="task-search">
            <Search size={16} aria-hidden />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label="Search tasks" type="search" />
            {query && (
              <button type="button" className="task-search-clear" onClick={() => setQuery('')} aria-label="Clear search">
                <X size={15} />
              </button>
            )}
          </label>
        </div>
      </div>

      {error && <p className="error-text">{error}</p>}
      {failed.map((s) => (
        <p key={s.projectId} className="tip">
          Couldn’t read {s.repo}’s issues: {s.error}
        </p>
      ))}

      {!tasks && !error && <Skeleton rows={4} />}

      {tasks &&
        (groups.some((g) => g.tasks.length) ? (
          groups.map((g) => (
            <TaskGroup key={g.project?.id ?? 'one'} project={g.project} repo={sources?.find((s) => s.projectId === g.project?.id)?.repo ?? null} tasks={g.tasks} onToggle={toggle} titled={!projectId} />
          ))
        ) : (
          <Group>
            <Empty icon={<ListChecks size={26} />} title={q ? 'No tasks match' : state === 'open' ? 'Nothing pending' : 'Nothing done yet'}>
              {!q && state === 'open' && <p>Add a task above. In a project on GitHub it becomes an issue there.</p>}
            </Empty>
          </Group>
        ))}
    </div>
  );
}

function TaskGroup({
  project,
  repo,
  tasks,
  onToggle,
  titled,
}: {
  project?: Project;
  repo: string | null;
  tasks: Task[];
  onToggle: (task: Task) => Promise<void>;
  titled: boolean;
}) {
  const name = project ? (project.general ? 'General' : project.name) : undefined;
  return (
    <Group
      title={titled ? <a href={`#/tasks/${project?.id}`}>{name}</a> : undefined}
      action={
        repo && (
          <a href={`https://github.com/${repo}/issues`} target="_blank" rel="noreferrer" className="group-link">
            {repo} <ExternalLink size={12} strokeWidth={2.4} />
          </a>
        )
      }
    >
      {tasks.map((t) => (
        <TaskRow key={`${t.projectId}/${t.ref}`} task={t} onToggle={onToggle} />
      ))}
    </Group>
  );
}
