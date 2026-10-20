import { MessageSquare, Plus, Settings } from 'lucide-react';
import { usePolled } from '../api';
import { BackBar, ChatTrail, Empty, Group, ProjectIcon, Skeleton } from '../components';
import type { Project } from '../types';
import { PROFILE_LABEL, shortPath, timeAgo } from '../util';

export function ProjectPage({ id }: { id: string }) {
  const { data: project, error } = usePolled<Project>(`/projects/${id}`, 4000);

  const gear = (
    <a href={`#/p/${id}/settings`} className="icon-btn bare" aria-label="Project settings">
      <Settings size={22} />
    </a>
  );

  if (error || !project) {
    return (
      <>
        <BackBar fallback="#/" label="Home" />
        {error ? <p className="error-text pad">{error}</p> : <Skeleton rows={3} />}
      </>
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
    <>
      <BackBar fallback="#/" label="Home" action={gear} />

      <header className="project-hero">
        <ProjectIcon project={project} size={52} />
        <div className="project-hero-text">
          <h1>{project.name}</h1>
          <p className="mono-meta one-line">{shortPath(project.path)}</p>
          <p className="hero-facts">
            {facts.map((f) => (
              <span key={f}>{f}</span>
            ))}
          </p>
        </div>
      </header>

      <div className="pad">
        <a href={`#/p/${id}/new`} className="btn btn-primary btn-block">
          <Plus size={20} strokeWidth={2.4} /> New chat
        </a>
      </div>

      {s && s.exists && !s.aiReady && !project.general && (
        <p className="pad tip">
          Agents do better with a CLAUDE.md. Try a chat like: “Read this repo and write a CLAUDE.md covering what it is, how to run
          it, and the conventions to follow.”
        </p>
      )}

      <Group title="Chats">
        {project.chats?.length ? (
          project.chats.map((c) => (
            <a key={c.id} href={`#/c/${c.id}`} className="cell flat">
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
          ))
        ) : (
          <Empty icon={<MessageSquare size={24} />} title="No chats yet" />
        )}
      </Group>
    </>
  );
}
