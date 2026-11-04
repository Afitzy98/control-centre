import DOMPurify from 'dompurify';
import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CirclePause, CircleX, Laptop, LoaderCircle } from 'lucide-react';
import { marked, type Token, type Tokens } from 'marked';
import { useMemo, useState, type ReactNode } from 'react';
import type { Project, RunStatus } from './types';
import { hueFor, initials, STATUS_LABEL } from './util';
import { openClickedImage } from './Lightbox';
import { Viz, vizKind, type VizKind } from './Viz';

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

/**
 * Puts an element's endless CSS animations, and its children's, on one shared clock: started at
 * the document's time zero. Two spinners then turn in step however far apart they mounted.
 * Use as a ref callback.
 */
export function syncAnimations(el: Element | null): void {
  if (!el || typeof el.getAnimations !== 'function') return;
  for (const animation of el.getAnimations({ subtree: true })) {
    if (animation.effect?.getTiming().iterations === Infinity) animation.startTime = 0;
  }
}

export function Spinner({ size = 20, className = '', label }: { size?: number; className?: string; label?: string }) {
  return (
    <LoaderCircle
      ref={syncAnimations}
      size={size}
      className={`spin ${className}`}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

/** The bouncing dots beside "Working…". */
export function Dots() {
  return (
    <span className="dots" ref={syncAnimations} aria-hidden>
      <i />
      <i />
      <i />
    </span>
  );
}

export function StatusIcon({ status, size = 20 }: { status: RunStatus; size?: number }) {
  const label = STATUS_LABEL[status];
  switch (status) {
    case 'running':
      return <Spinner className="st st-running" size={size} label={label} />;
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

/**
 * A project's tile: its logo when it has one (served by the API, never inlined), else its
 * monogram, or a laptop for the General project. A logo that fails to load falls back too.
 */
export function ProjectIcon({
  project,
  size = 40,
}: {
  project: Pick<Project, 'name' | 'general'> & Partial<Pick<Project, 'id' | 'icon' | 'updated_at'>>;
  size?: number;
}) {
  const src = project.id && project.icon ? `/api/projects/${project.id}/icon?v=${project.updated_at ?? 0}` : null;
  const [failed, setFailed] = useState<string | null>(null);
  if (src && failed !== src) {
    return (
      <img
        className="project-logo"
        src={src}
        alt=""
        width={size}
        height={size}
        style={{ width: size, height: size }}
        onError={() => setFailed(src)}
        draggable={false}
      />
    );
  }
  if (!project.general) return <Monogram name={project.name} size={size} />;
  return (
    <span className="monogram general" style={{ width: size, height: size }} aria-hidden>
      <Laptop size={size * 0.5} strokeWidth={2} />
    </span>
  );
}

/** How many runs replied or finished since you last looked: on a chat, or summed on a project. */
export function Unread({ count, className = '' }: { count?: number; className?: string }) {
  if (!count) return null;
  return (
    <span className={`unread ${className}`} aria-label={`${count} new`} title={`${count} new since you last looked`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

/** A chat's state at the end of a row: live, failed or waiting; otherwise a chevron. */
export function ChatTrail({ status }: { status: RunStatus }) {
  return status === 'running' || status === 'waiting' || status === 'error' ? <StatusIcon status={status} /> : <Chevron />;
}

export function Group({ title, tone, action, children }: { title?: ReactNode; tone?: 'amber'; action?: ReactNode; children: ReactNode }) {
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

/**
 * A choice shown as a pill that fits its current label. The native <select> sits invisibly
 * on top, so a phone opens its own picker.
 */
export function SelectPill<T extends string>({
  label,
  icon,
  value,
  options,
  onChange,
  className = '',
}: {
  label: string;
  icon?: ReactNode;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <label className={`select-pill ${className}`}>
      {icon}
      <span className="select-pill-text">{options.find((o) => o.value === value)?.label ?? value}</span>
      <ChevronDown size={13} strokeWidth={2.4} className="select-pill-chev" aria-hidden />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A page's title block: optional tile, a large title, a quiet line under it, and actions on the right. */
export function PageTitle({
  icon,
  title,
  meta,
  actions,
  className = '',
}: {
  icon?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`page-title ${className}`}>
      {icon}
      <div className="page-title-text">
        <h1>{title}</h1>
        {meta && <div className="page-meta">{meta}</div>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function Chevron() {
  return <ChevronRight className="chev" size={18} aria-hidden />;
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="group-body" aria-busy="true" ref={syncAnimations}>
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
// An image the agent shows by its absolute path on this Mac (a plot it rendered) comes through /api/files.
function localImage(token: Token) {
  if (token.type !== 'image') return;
  const href = token.href.startsWith('file://') ? decodeURI(token.href.slice('file://'.length)) : token.href;
  if (href.startsWith('/') && !href.startsWith('//') && !href.startsWith('/api/')) token.href = `/api/files?path=${encodeURIComponent(href)}`;
}

const toHtml = (tokens: Token[]) =>
  DOMPurify.sanitize(marked.parser(tokens), { ADD_ATTR: ['target'] }).replace(/<a /g, '<a target="_blank" rel="noreferrer" ');

type Part = { kind: 'html'; html: string } | { kind: VizKind; source: string; done: boolean };

/** Prose as HTML, with each chart or diagram block taken out to be drawn. */
function parts(text: string): Part[] {
  const tokens = marked.lexer(text);
  marked.walkTokens(tokens, localImage);
  const out: Part[] = [];
  let run: Token[] = [];
  const flush = () => {
    if (run.length) out.push({ kind: 'html', html: toHtml(run) });
    run = [];
  };
  for (const token of tokens) {
    const kind = token.type === 'code' ? vizKind(token.lang) : null;
    if (!kind) {
      run.push(token);
      continue;
    }
    flush();
    // Still being written while the closing fence hasn't arrived.
    out.push({ kind, source: (token as Tokens.Code).text, done: /\n\s*(`{3,}|~{3,})\s*$/.test(token.raw) });
  }
  flush();
  return out;
}

/** Agent output is markdown; sanitised because it can echo content from files or the web. */
export function Markdown({ text }: { text: string }) {
  const split = useMemo(() => parts(text), [text]);
  if (split.length === 1 && split[0].kind === 'html') return <div className="md" onClick={openClickedImage} dangerouslySetInnerHTML={{ __html: split[0].html }} />;
  return (
    <div className="md" onClick={openClickedImage}>
      {split.map((part, i) =>
        part.kind === 'html' ? (
          <div key={i} className="md-part" dangerouslySetInnerHTML={{ __html: part.html }} />
        ) : (
          <Viz key={i} kind={part.kind} source={part.source} done={part.done} />
        ),
      )}
    </div>
  );
}
