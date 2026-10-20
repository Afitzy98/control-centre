import { useEffect, useState } from 'react';
import { api, usePolled } from '../api';
import { Group, PageTitle, Skeleton } from '../components';
import { Crumb, TopBar } from '../shell';
import type { Profile, Project } from '../types';
import { MODEL_SUGGESTIONS, modelLabel, PROFILE_LABEL, PROFILES, shortPath } from '../util';

export function ProjectSettingsPage({ id }: { id: string }) {
  const { data: project, error, reload } = usePolled<Project>(`/projects/${id}`, 0);

  if (error || !project) {
    return (
      <div className="page">
        <TopBar back={{ href: `#/p/${id}`, label: 'Project' }} />
        {error ? <p className="error-text">{error}</p> : <Skeleton rows={3} />}
      </div>
    );
  }

  const s = project.status;
  const git = s?.git;

  return (
    <div className="page">
      <TopBar back={{ href: `#/p/${id}`, label: project.name }} title="Settings" subtitle={project.name} />
      <Crumb href={`#/p/${id}`} label={project.name} />
      <PageTitle title="Settings" meta={<p className="mono-meta">{shortPath(project.path)}</p>} />

      <div className="facts">
        <div className="fact">
          <span className="fact-label">Branch</span>
          <span className="fact-value">{git ? git.branch : 'Not a git repo'}</span>
        </div>
        <div className="fact">
          <span className="fact-label">Changes</span>
          <span className="fact-value">{git ? (git.changes ? `${git.changes} uncommitted` : 'Clean') : '—'}</span>
        </div>
        <div className="fact">
          <span className="fact-label">CLAUDE.md</span>
          <span className={`fact-value ${s?.aiReady ? '' : 'soft-warn'}`}>{s?.aiReady ? 'Present' : 'Missing'}</span>
        </div>
        <div className="fact">
          <span className="fact-label">Permissions</span>
          <span className="fact-value">{PROFILE_LABEL[project.profile].name}</span>
        </div>
      </div>

      <ProjectSettings project={project} onSaved={reload} />
    </div>
  );
}

function ProjectSettings({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [profile, setProfile] = useState<Profile>(project.profile);
  const [model, setModel] = useState(project.model ?? '');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => setMessage(null), [name, description, profile, model]);

  async function save() {
    try {
      await api(`/projects/${project.id}`, { method: 'PATCH', body: { name, description, profile, model } });
      setMessage('Saved');
      onSaved();
    } catch (e) {
      setMessage((e as Error).message);
    }
  }

  async function remove() {
    if (!confirm(`Remove ${project.name}? The folder and its files are not touched.`)) return;
    try {
      await api(`/projects/${project.id}`, { method: 'DELETE' });
      window.location.hash = '#/';
    } catch (e) {
      setMessage((e as Error).message);
    }
  }

  return (
    <Group title="Defaults for new chats">
      <label className="form-cell">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="form-cell">
        <span>Permissions</span>
        <select value={profile} onChange={(e) => setProfile(e.target.value as Profile)}>
          {PROFILES.map((p) => (
            <option key={p} value={p}>
              {PROFILE_LABEL[p].name}
            </option>
          ))}
        </select>
      </label>
      <p className="form-hint">{PROFILE_LABEL[profile].hint}</p>
      <label className="form-cell">
        <span>Model</span>
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">Claude Code default</option>
          {[...new Set([...MODEL_SUGGESTIONS, model].filter(Boolean))].map((m) => (
            <option key={m} value={m}>
              {modelLabel(m)}
            </option>
          ))}
        </select>
      </label>
      <label className="form-cell stacked">
        <span>Notes</span>
        <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Anything to remember about this project" />
      </label>
      <div className="form-actions">
        {project.general ? (
          <span className="muted small">Your home folder</span>
        ) : (
          <button type="button" className="btn btn-quiet-danger" onClick={remove}>
            Remove project
          </button>
        )}
        <div className="form-actions-right">
          {message && <span className="muted small">{message}</span>}
          <button type="button" className="btn btn-small btn-primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Group>
  );
}
