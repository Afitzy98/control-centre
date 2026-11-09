import { useEffect, useState } from 'react';
import { api, usePolled } from '../api';
import { Group, PageTitle, ProjectIcon, Skeleton } from '../components';
import { Crumb, TopBar } from '../shell';
import type { Meta, Profile, Project } from '../types';
import { defaultLabel, modelName, useModels } from '../models';
import { PROFILE_LABEL, PROFILES, shortPath } from '../util';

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
  const [account, setAccount] = useState(project.account);
  const accounts = usePolled<Meta>('/meta', 0).data?.accounts ?? [];
  const savedIcon = shortPath(project.icon ?? '');
  const [icon, setIcon] = useState(savedIcon);
  const [message, setMessage] = useState<string | null>(null);
  const models = useModels();
  const main = models?.models.filter((m) => m.group === 'main') ?? [];
  const other = models?.models.filter((m) => m.group === 'other') ?? [];
  const unknown = model && models && !models.models.some((m) => m.value === model);

  useEffect(() => setMessage(null), [name, description, profile, model, account, icon]);

  async function save() {
    try {
      await api(`/projects/${project.id}`, { method: 'PATCH', body: { name, description, profile, model, account, ...(icon.trim() !== savedIcon ? { icon } : {}) } });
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
          <option value="">{defaultLabel(models)}</option>
          {main.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
          {unknown && <option value={model}>{modelName(model, models)}</option>}
          {other.length > 0 && (
            <optgroup label="Other versions">
              {other.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      {accounts.length > 1 && (
        <>
          <label className="form-cell">
            <span>Account</span>
            <select value={account} onChange={(e) => setAccount(e.target.value)}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          <p className="form-hint">The Claude login its agents run on, and whose usage they count against. Chats carry on from where they were.</p>
        </>
      )}
      <label className="form-cell stacked">
        <span className="icon-label">
          Icon
          <ProjectIcon project={{ ...project, icon: icon.trim() === savedIcon ? project.icon : null }} size={28} />
        </span>
        <input
          className="mono-input"
          value={icon}
          onChange={(e) => setIcon(e.target.value)}
          placeholder="~/code/my-repo/branding/logo.svg"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <p className="form-hint">An .svg, .png, .jpg, .webp or .ico file. Leave empty for the coloured initials.</p>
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
