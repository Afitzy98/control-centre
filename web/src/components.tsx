import DOMPurify from 'dompurify';
import { ChevronLeft, ChevronRight, CircleAlert, CircleCheck, CirclePause, CircleX, Laptop, LoaderCircle } from 'lucide-react';
import { marked } from 'marked';
import { useMemo, type ReactNode } from 'react';
import type { Project, RunStatus } from './types';
import { hueFor, initials, STATUS_LABEL } from './util';

export function Monogram({ name, size = 40 }: { name: string; size?: number }) {
  return (
    <span
      className="monogram"
      style={{ '--hue': hueFor(name), width: size, height: size, fontSize: size * 0.4 } as React.CSSProperties}
      aria-hidden
    >
      {initials(name)}
    </span>
  );
}

export function StatusIcon({ status, size = 20 }: { status: RunStatus; size?: number }) {
  const label = STATUS_LABEL[status];
  switch (status) {
    case 'running':
      return <LoaderCircle className="st st-running spin" size={size} aria-label={label} />;
    case 'waiting':
      return <span className="pill-waiting">Needs you</span>;
    case 'done':
      return <CircleCheck className="st st-done" size={size} aria-label={label} />;
    case 'error':
      return <CircleX className="st st-error" size={size} aria-label={label} />;
    case 'stopped':
      return <CirclePause className="st st-muted" size={size} aria-label={label} />;
    case 'interrupted':
      return <CircleAlert className="st st-muted" size={size} aria-label={label} />;
  }
}

/** A project's tile: its monogram, or a laptop for the General project. */
export function ProjectIcon({ project, size = 40 }: { project: Pick<Project, 'name' | 'general'>; size?: number }) {
  if (!project.general) return <Monogram name={project.name} size={size} />;
  return (
    <span className="monogram general" style={{ width: size, height: size }} aria-hidden>
      <Laptop size={size * 0.5} strokeWidth={2} />
    </span>
  );
}

/** A chat's state at the end of a row: live, failed or waiting; otherwise a chevron. */
export function ChatTrail({ status }: { status: RunStatus }) {
  return status === 'running' || status === 'waiting' || status === 'error' ? <StatusIcon status={status} /> : <Chevron />;
}

export function Group({ title, tone, action, children }: { title?: string; tone?: 'amber'; action?: ReactNode; children: ReactNode }) {
  return (
    <section className={`group ${tone ? `group-${tone}` : ''}`}>
      {(title || action) && (
        <div className="group-head">
          {title && <h2>{title}</h2>}
          {action}
        </div>
      )}
      <div className="group-body">{children}</div>
    </section>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      {icon && <div className="empty-icon">{icon}</div>}
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
    </div>
  );
}

export function LargeTitle({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <header className="large-title">
      <div>
        <h1>{title}</h1>
        {subtitle && <p className="subtitle">{subtitle}</p>}
      </div>
      {action}
    </header>
  );
}

/** Top bar for detail screens: back on the left, optional action on the right. */
export function BackBar({ fallback, label, action }: { fallback: string; label: string; action?: ReactNode }) {
  function back(e: React.MouseEvent) {
    e.preventDefault();
    if (sessionStorage.getItem('cc:navigated')) {
      window.history.back();
    } else {
      window.location.hash = fallback;
    }
  }
  return (
    <nav className="backbar">
      <a href={fallback} onClick={back} className="back">
        <ChevronLeft size={24} strokeWidth={2.2} />
        {label}
      </a>
      {action}
    </nav>
  );
}

export function Chevron() {
  return <ChevronRight className="chev" size={18} aria-hidden />;
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="group-body" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div className="cell" key={i}>
          <span className="sk sk-avatar" />
          <div className="cell-body">
            <span className="sk sk-line" style={{ width: '40%' }} />
            <span className="sk sk-line" style={{ width: '85%' }} />
          </div>
        </div>
      ))}
    </div>
  );
}

marked.setOptions({ gfm: true, breaks: true });

/** Agent output is markdown; sanitised because it can echo content from files or the web. */
export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(text, { async: false }) as string;
    return DOMPurify.sanitize(raw, { ADD_ATTR: ['target'] }).replace(/<a /g, '<a target="_blank" rel="noreferrer" ');
  }, [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}
