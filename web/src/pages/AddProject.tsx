import { Check, FolderOpen } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, usePolled } from '../api';
import { Empty, Group, Monogram, PageTitle, Skeleton } from '../components';
import { Crumb, TopBar } from '../shell';
import type { DiscoveredFolder, Meta, Project } from '../types';
import { shortPath } from '../util';
import { useMachine } from '../machine';

export function AddProject() {
  const machine = useMachine();
  const { data: folders, reload } = usePolled<DiscoveredFolder[]>('/discover', 0);
  const { data: meta } = usePolled<Meta>('/meta', 0);
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function add(folderPath: string) {
    setBusy(folderPath);
    setError(null);
    try {
      const project = await api<Project>('/projects', { body: { path: folderPath } });
      window.location.hash = `#/p/${project.id}`;
    } catch (e) {
      setError((e as Error).message);
      void reload();
    } finally {
      setBusy(null);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (path.trim()) void add(path.trim());
  }

  const roots = meta?.projectRoots ?? [];

  return (
    <div className="page">
      <TopBar back={{ href: '#/', label: 'Overview' }} />
      <Crumb href="#/" label="Overview" />
      <PageTitle title="Add project" meta={`Any folder on your ${machine}. Agents start inside it.`} />

      <form onSubmit={submit} className="inline-form">
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="~/code/my-repo"
          aria-label="Folder path"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="mono-input"
        />
        <button className="btn btn-primary" disabled={!path.trim() || busy !== null}>
          Add
        </button>
      </form>
      {error && <p className="error-text">{error}</p>}

      {roots.length === 0 ? (
        <Empty icon={<FolderOpen size={28} />} title="No folders to suggest">
          <p>Set PROJECT_ROOTS in .env, for example ~/code, to list the folders inside it here.</p>
        </Empty>
      ) : !folders ? (
        <Skeleton rows={3} />
      ) : (
        <Group
          title={
            <>
              In <span className="path">{roots.map((r) => shortPath(r)).join(' and ')}</span>
            </>
          }
        >
          {folders.length === 0 && <p className="cell muted">No folders found.</p>}
          {folders.map((f) => (
            <div key={f.path} className="cell">
              <Monogram name={f.name} size={36} />
              <div className="cell-body">
                <p className="cell-title">{f.name}</p>
                <p className="cell-meta">
                  {[f.isGit ? 'git' : null, f.aiReady ? 'CLAUDE.md' : null].filter(Boolean).join(', ') || 'Folder'}
                </p>
              </div>
              <div className="cell-trail">
                {f.added ? (
                  <span className="added">
                    <Check size={16} /> Added
                  </span>
                ) : (
                  <button className="btn btn-small" onClick={() => add(f.path)} disabled={busy !== null}>
                    Add
                  </button>
                )}
              </div>
            </div>
          ))}
        </Group>
      )}
    </div>
  );
}
