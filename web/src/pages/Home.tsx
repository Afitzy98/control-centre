import { FolderOpen, Plus } from 'lucide-react';
import { usePolled } from '../api';
import { Chevron, Empty, Group, LargeTitle, Monogram, ProjectIcon, Skeleton, StatusIcon } from '../components';
import type { Project, Run } from '../types';
import { shortPath, timeAgo } from '../util';

export function Home() {
  const { data: projects, error } = usePolled<Project[]>('/projects', 4000);
  const { data: live } = usePolled<Run[]>('/runs?live=1', 3000);

  const waiting = live?.filter((r) => r.status === 'waiting') ?? [];
  const working = live?.filter((r) => r.status === 'running') ?? [];
  const subtitle = !live
    ? undefined
    : [working.length ? `${working.length} working` : null, waiting.length ? `${waiting.length} needs you` : null]
        .filter(Boolean)
        .join(', ') || 'Nothing running';

  const general = projects?.find((p) => p.general);
  const others = (projects ?? [])
    .filter((p) => !p.general)
    .sort((a, b) => (b.latestChat?.updated_at ?? b.created_at) - (a.latestChat?.updated_at ?? a.created_at));

  return (
    <>
      <LargeTitle
        title="Control centre"
        subtitle={subtitle}
        action={
          <a href="#/add" className="icon-btn filled" aria-label="Add project">
            <Plus size={22} />
          </a>
        }
      />
      {error && <p className="error-text pad">{error}</p>}

      {waiting.length > 0 && (
        <Group title="Needs you" tone="amber">
          {waiting.map((r) => (
            <a key={r.id} href={`#/c/${r.chat_id}`} className="cell">
              <Monogram name={r.project_name ?? '?'} size={36} />
              <div className="cell-body">
                <p className="cell-kicker">{r.project_name}</p>
                <p className="cell-title clamp-2">{r.prompt}</p>
              </div>
              <div className="cell-trail">
                <Chevron />
              </div>
            </a>
          ))}
        </Group>
      )}

      {!projects && !error && <Skeleton rows={4} />}

      {general && (
        <div className="group">
          <div className="group-body">
            <ProjectRow project={general} />
          </div>
        </div>
      )}

      {projects && (
        <Group title="Projects">
          {others.length ? (
            others.map((p) => <ProjectRow key={p.id} project={p} />)
          ) : (
            <Empty icon={<FolderOpen size={28} />} title="No projects yet">
              <p>Add a folder on your Mac to chat with an agent about it.</p>
              <a href="#/add" className="btn btn-primary">
                Add project
              </a>
            </Empty>
          )}
        </Group>
      )}
    </>
  );
}

function ProjectRow({ project: p }: { project: Project }) {
  const chat = p.latestChat;
  const preview =
    p.status?.exists === false
      ? 'Folder missing'
      : chat
        ? chat.title
        : p.general
          ? 'Ask anything, or check on your Mac'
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
      <div className="cell-trail">{p.live ? <StatusIcon status={p.live} /> : <Chevron />}</div>
    </a>
  );
}
