import { ListChecks, MessageSquare, Settings, SquarePen } from 'lucide-react';
import { usePolled } from '../api';
import { ChatTrail, Empty, Group, PageTitle, ProjectIcon, Skeleton, Unread } from '../components';
import { Crumb, TopBar } from '../shell';
import { useChatMenuTrigger } from '../ChatMenu';
import type { ChatSummary, Project } from '../types';
import { PROFILE_LABEL, shortPath, timeAgo } from '../util';
import { TaskRow, useTaskList } from '../Tasks';

export function ProjectPage({ id }: { id: string }) {
  const { data: project, error } = usePolled<Project>(`/projects/${id}`, 4000);

  const gear = (
    <a href={`#/p/${id}/settings`} className="icon-btn" aria-label="Project settings">
      <Settings size={21} />
    </a>
  );
  const back = { href: '#/', label: 'Overview' };

  if (error || !project) {
    return (
      <div className="page">
        <TopBar back={back} />
        {error ? <p className="error-text">{error}</p> : <Skeleton rows={3} />}
      </div>
    );
  }

  const s = project.status;
  const git = s?.git;
  const facts = [
    s?.exists === false ? 'Folder missing' : null,
    git?.branch,
    git ? (git.changes ? `${git.changes} changed` : 'Clean') : null,
    PROFILE_LABEL[project.profile].name,
  ].filter(Boolean);

  return (
    <div className="page">
      <TopBar back={back} actions={gear} />
      <Crumb {...back} />
      <PageTitle
        className="project-title"
        icon={<ProjectIcon project={project} size={52} />}
        title={project.name}
        meta={
          <>
            <p className="mono-meta one-line">{shortPath(project.path)}</p>
            <p className="facts-line">
              {facts.map((f) => (
                <span key={f}>{f}</span>
              ))}
            </p>
          </>
        }
        actions={
          <>
            <a href={`#/p/${id}/settings`} className="btn btn-ghost">
              <Settings size={18} /> Settings
            </a>
            <a href={`#/p/${id}/new`} className="btn btn-primary">
              <SquarePen size={18} /> New chat
            </a>
          </>
        }
      />

      <a href={`#/p/${id}/new`} className="btn btn-primary btn-block phone-only">
        <SquarePen size={19} /> New chat
      </a>

      {s && s.exists && !s.aiReady && !project.general && (
        <p className="tip">
          Agents do better with a CLAUDE.md. Try a chat like: “Read this repo and write a CLAUDE.md covering what it is, how to run
          it, and the conventions to follow.”
        </p>
      )}

      <ProjectTasks projectId={id} />

      <Group title="Chats">
        {project.chats?.length ? (
          project.chats.map((c) => <ChatCell key={c.id} chat={c} projectId={id} />)
        ) : (
          <Empty icon={<MessageSquare size={24} />} title="No chats yet" />
        )}
      </Group>
    </div>
  );
}

/** A chat in the list: right click or long press to rename or delete it. */
function ChatCell({ chat: c, projectId }: { chat: ChatSummary; projectId: string }) {
  const menu = useChatMenuTrigger({ id: c.id, title: c.title, projectId });
  return (
    <a href={`#/c/${c.id}`} className="cell flat chat-cell" {...menu}>
      <div className="cell-body">
        <p className="cell-title clamp-2">{c.title}</p>
        <p className="cell-line cell-meta">
          <span className="one-line">{c.preview ?? (c.status === 'running' ? 'Working…' : '')}</span>
          <span className="cell-time">{timeAgo(c.updated_at)}</span>
        </p>
      </div>
      <div className="cell-trail">
        <Unread count={c.unread} />
        <ChatTrail status={c.status} />
      </div>
    </a>
  );
}

const PROJECT_TASKS = 5;

/** The project's open tasks, the newest few, with the way to the rest. */
function ProjectTasks({ projectId }: { projectId: string }) {
  const { tasks, toggle } = useTaskList(projectId, 'open');
  if (!tasks) return null;
  const all = `#/tasks/${projectId}`;
  return (
    <Group
      title="Tasks"
      action={
        tasks.length > 0 && (
          <a href={all} className="group-link">
            {tasks.length > PROJECT_TASKS ? `All ${tasks.length}` : 'All tasks'}
          </a>
        )
      }
    >
      {tasks.length ? (
        tasks.slice(0, PROJECT_TASKS).map((t) => <TaskRow key={t.ref} task={t} onToggle={toggle} />)
      ) : (
        <a href={all} className="cell flat cell-add">
          <span className="add-tile">
            <ListChecks size={19} strokeWidth={2.2} />
          </span>
          <div className="cell-body">
            <p className="cell-title">Add a task</p>
          </div>
        </a>
      )}
    </Group>
  );
}
