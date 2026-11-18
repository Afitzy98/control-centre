import { FolderPlus, FolderOpen, ListChecks, Plus, SquarePen } from 'lucide-react';
import { Chevron, syncAnimations, Empty, Group, PageTitle, ProjectIcon, Skeleton, StatusIcon, Unread } from '../components';
import { TopBar, useShell } from '../shell';
import type { Project } from '../types';
import { MacStatsCard } from '../MacStats';
import { UsageMeters } from '../Usage';
import { shortPath, timeAgo } from '../util';
import { useTaskCounts } from '../Tasks';
import { useMachine } from '../machine';

export function Home() {
  const machine = useMachine();
  const { projects, projectsError: error, live } = useShell();
  const taskCounts = useTaskCounts();
  const openTasks = Object.values(taskCounts ?? {}).reduce((n, c) => n + c, 0);

  const waiting = live?.filter((r) => r.status === 'waiting') ?? [];
  const working = live?.filter((r) => r.status === 'running') ?? [];
  const subtitle = !live
    ? ' '
    : [working.length ? `${working.length} working` : null, waiting.length ? `${waiting.length} ${waiting.length === 1 ? 'needs' : 'need'} you` : null]
        .filter(Boolean)
        .join(' · ') || 'Nothing running';

  const general = projects?.find((p) => p.general);
  const others = (projects ?? [])
    .filter((p) => !p.general)
    .sort((a, b) => (b.latestChat?.updated_at ?? b.created_at) - (a.latestChat?.updated_at ?? a.created_at));
  const newChat = general && `#/p/${general.id}/new`;

  return (
    <div className="page">
      <TopBar
        actions={
          newChat && (
            <a href={newChat} className="icon-btn" aria-label="New chat">
              <SquarePen size={21} />
            </a>
          )
        }
      />
      <PageTitle
        title="Overview"
        meta={
          <span className="status-line">
            {working.length > 0 && <span className="live-dot" ref={syncAnimations} aria-hidden />}
            {subtitle}
          </span>
        }
        actions={
          <>
            <a href="#/add" className="btn btn-ghost">
              <FolderPlus size={18} /> Add project
            </a>
            {newChat && (
              <a href={newChat} className="btn btn-primary">
                <SquarePen size={18} /> New chat
              </a>
            )}
          </>
        }
      />
      {error && <p className="error-text">{error}</p>}

      <UsageMeters className="home-usage" />

      {waiting.length > 0 && (
        <Group title="Needs you" tone="amber">
          {waiting.map((r) => (
            <a key={r.id} href={`#/c/${r.chat_id}`} className="cell">
              <ProjectIcon project={projects?.find((p) => p.id === r.project_id) ?? { name: r.project_name ?? '?', general: false }} size={36} />
              <div className="cell-body">
                <p className="cell-kicker">{r.project_name}</p>
                <p className="cell-title clamp-2">{r.chat_title ?? r.prompt}</p>
              </div>
              <div className="cell-trail">
                <span className="pill-waiting">Review</span>
              </div>
            </a>
          ))}
        </Group>
      )}

      {!projects && !error && <Skeleton rows={4} />}

      {projects && (
        <div className="group">
          <div className="group-body">
            {general && <ProjectRow project={general} />}
            <a href="#/tasks" className="cell">
              <span className="add-tile task-tile">
                <ListChecks size={21} strokeWidth={2.2} />
              </span>
              <div className="cell-body">
                <p className="cell-title">Tasks</p>
                <p className="cell-meta one-line">{taskCounts ? (openTasks ? `${openTasks} open` : 'Nothing pending') : ' '}</p>
              </div>
              <div className="cell-trail">
                <Chevron />
              </div>
            </a>
          </div>
        </div>
      )}

      {projects && (
        <Group title="Projects">
          {others.length ? (
            <>
              {others.map((p) => (
                <ProjectRow key={p.id} project={p} />
              ))}
              <a href="#/add" className="cell cell-add">
                <span className="add-tile">
                  <Plus size={20} strokeWidth={2.4} />
                </span>
                <div className="cell-body">
                  <p className="cell-title">Add project</p>
                </div>
              </a>
            </>
          ) : (
            <Empty icon={<FolderOpen size={28} />} title="No projects yet">
              <p>Add a folder on your {machine} to chat with an agent about it.</p>
              <a href="#/add" className="btn btn-primary">
                Add project
              </a>
            </Empty>
          )}
        </Group>
      )}

      <MacStatsCard className="phone-only" />
    </div>
  );
}

function ProjectRow({ project: p }: { project: Project }) {
  const machine = useMachine();
  const chat = p.latestChat;
  const preview =
    p.status?.exists === false
      ? 'Folder missing'
      : chat
        ? chat.title
        : p.general
          ? `Ask anything, or check on your ${machine}`
          : shortPath(p.path);
  return (
    <a href={`#/p/${p.id}`} className="cell">
      <ProjectIcon project={p} />
      <div className="cell-body">
        <p className="cell-line">
          <span className="cell-title one-line">{p.name}</span>
          {chat && <span className="cell-time">{timeAgo(chat.updated_at)}</span>}
        </p>
        <p className="cell-meta one-line">{preview}</p>
      </div>
      <div className="cell-trail">
        <Unread count={p.unread} />
        {p.live ? <StatusIcon status={p.live} /> : <Chevron />}
      </div>
    </a>
  );
}
