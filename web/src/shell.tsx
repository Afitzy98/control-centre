import { ArrowLeft, ChevronLeft, ListChecks, Menu, MessagesSquare, PanelLeftClose, PanelLeftOpen, Plus, SquarePen, X } from 'lucide-react';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePolled } from './api';
import { ProjectIcon, Spinner, Unread } from './components';
import { Brand, Logo } from './Logo';
import { useChatMenuTrigger } from './ChatMenu';
import type { ChatSummary, Project, Run } from './types';
import { MacStatsSide } from './MacStats';
import { UsageMeters } from './Usage';
import { useTaskCounts } from './Tasks';
import { useMessagingCount } from './Messages';

// The app around every screen: the sidebar (a drawer on a phone), and the data it shares
// with the pages, so the project list and live runs are fetched once.

interface Shell {
  projects: Project[] | null;
  projectsError: string | null;
  live: Run[] | null;
  activeProjectId: string | null;
  activeChatId: string | null;
  /** A chat screen says which project it belongs to, so the sidebar can highlight it. */
  noteChat: (chatId: string, projectId: string) => void;
  openDrawer: () => void;
}

const ShellContext = createContext<Shell | null>(null);

export function useShell(): Shell {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error('useShell outside the shell');
  return shell;
}

const COLLAPSED_KEY = 'cc:sidebar';

/** Collapsed is a desktop choice, remembered in this browser. main.tsx applies it before the first paint. */
export function applyStoredSidebar(): void {
  if (localStorage.getItem(COLLAPSED_KEY) === 'collapsed') document.documentElement.classList.add('side-collapsed');
}

export function ShellProvider({ route, children }: { route: string[]; children: ReactNode }) {
  const { data: projects, error: projectsError } = usePolled<Project[]>('/projects', 4000);
  const { data: live } = usePolled<Run[]>('/runs?live=1', 3000);
  const [chatProject, setChatProject] = useState<{ chatId: string; projectId: string } | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [section, id] = route;
  const path = route.join('/');

  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setDrawer(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);

  const activeProjectId =
    section === 'p' && id ? id : section === 'c' && chatProject?.chatId === id ? chatProject.projectId : null;

  const shell: Shell = {
    projects,
    projectsError,
    live,
    activeProjectId,
    activeChatId: section === 'c' ? (id ?? null) : null,
    noteChat: (chatId, projectId) =>
      setChatProject((prev) => (prev?.chatId === chatId && prev.projectId === projectId ? prev : { chatId, projectId })),
    openDrawer: () => setDrawer(true),
  };

  return (
    <ShellContext.Provider value={shell}>
      <div className={`app ${drawer ? 'drawer-open' : ''}`}>
        <Sidebar onClose={() => setDrawer(false)} onTasks={section === 'tasks' || section === 't'} onMessages={section === 'messages'} />
        <div className="scrim" onClick={() => setDrawer(false)} aria-hidden />
        {children}
      </div>
    </ShellContext.Provider>
  );
}

const byName = (a: Project, b: Project) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
const SIDE_CHATS = 5;

function Sidebar({ onClose, onTasks, onMessages }: { onClose: () => void; onTasks: boolean; onMessages: boolean }) {
  const { projects, live, activeProjectId, activeChatId } = useShell();
  const pausedPairs = useMessagingCount();
  const taskCounts = useTaskCounts();
  const openTasks = Object.values(taskCounts ?? {}).reduce((n, c) => n + c, 0);
  const [collapsed, setCollapsed] = useState(() => document.documentElement.classList.contains('side-collapsed'));
  const waiting = live?.filter((r) => r.status === 'waiting') ?? [];
  const general = projects?.find((p) => p.general);
  const others = (projects ?? []).filter((p) => !p.general).sort(byName);
  const newChatIn = activeProjectId ?? general?.id;

  function toggle() {
    const next = !collapsed;
    setCollapsed(next);
    document.documentElement.classList.toggle('side-collapsed', next);
    localStorage.setItem(COLLAPSED_KEY, next ? 'collapsed' : 'open');
  }

  return (
    <aside className="sidebar" aria-label="Navigation">
      <div className="side-head">
        <a href="#/" className="side-brand" aria-label="Control centre overview">
          <Brand size={28} />
        </a>
        <button type="button" className="icon-btn side-close" onClick={onClose} aria-label="Close menu">
          <X size={22} />
        </button>
      </div>

      {newChatIn && (
        <a href={`#/p/${newChatIn}/new`} className="side-new" title="New chat">
          <SquarePen size={18} strokeWidth={2.2} />
          <span className="side-label">New chat</span>
        </a>
      )}

      <nav className="side-nav">
        {waiting.length > 0 && (
          <div className="side-group side-amber">
            <p className="side-title">
              Needs you <span className="side-count">{waiting.length}</span>
            </p>
            {waiting.map((r) => {
              const project = projects?.find((p) => p.id === r.project_id);
              return (
              <a
                key={r.id}
                href={`#/c/${r.chat_id}`}
                className={`side-row ${activeChatId === r.chat_id ? 'active' : ''}`}
                title={`${r.project_name}: ${r.chat_title ?? r.prompt}`}
              >
                <span className="side-icon">
                  <ProjectIcon project={project ?? { name: r.project_name ?? '?', general: false }} size={24} />
                  <span className="side-badge" aria-hidden />
                </span>
                <span className="side-label">
                  <span className="side-kicker">{r.project_name}</span>
                  {r.chat_title ?? r.prompt}
                </span>
              </a>
              );
            })}
          </div>
        )}

        <div className="side-group">
          <a
            href="#/tasks"
            className={`side-row ${onTasks ? 'active current' : ''}`}
            aria-current={onTasks ? 'page' : undefined}
            title="Tasks"
          >
            <span className="side-icon">
              <ListChecks size={20} />
            </span>
            <span className="side-label">Tasks</span>
            {openTasks > 0 && <span className="side-num">{openTasks}</span>}
          </a>
          <a
            href="#/messages"
            className={`side-row ${onMessages ? 'active current' : ''}`}
            aria-current={onMessages ? 'page' : undefined}
            title="Messages between chats"
          >
            <span className="side-icon">
              <MessagesSquare size={20} />
            </span>
            <span className="side-label">Messages</span>
            {pausedPairs > 0 && (
              <span className="side-num" title="Paused, waiting for you">
                {pausedPairs}
              </span>
            )}
          </a>
          {general && <ProjectRow project={general} active={activeProjectId === general.id} activeChatId={activeChatId} />}
        </div>

        <div className="side-group">
          <p className="side-title">Projects</p>
          {others.map((p) => (
            <ProjectRow key={p.id} project={p} active={activeProjectId === p.id} activeChatId={activeChatId} />
          ))}
          <a href="#/add" className="side-row side-quiet" title="Add project">
            <span className="side-icon side-plus">
              <Plus size={16} strokeWidth={2.4} />
            </span>
            <span className="side-label">Add project</span>
          </a>
        </div>
      </nav>

      <MacStatsSide />
      <UsageMeters className="side-usage" />

      <button type="button" className="side-row side-collapse" onClick={toggle} aria-pressed={collapsed} title={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}>
        <span className="side-icon">{collapsed ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}</span>
        <span className="side-label">Collapse</span>
      </button>
    </aside>
  );
}

function ProjectRow({ project, active, activeChatId }: { project: Project; active: boolean; activeChatId: string | null }) {
  // The open project lists its latest chats underneath, so you can move between them.
  const { data: detail } = usePolled<Project>(active ? `/projects/${project.id}` : null, 5000);
  const all = (active && detail?.id === project.id ? detail.chats : null) ?? [];
  const chats = all.slice(0, SIDE_CHATS);
  const current = all.find((c) => c.id === activeChatId);
  if (current && !chats.includes(current)) chats.push(current);

  return (
    <>
      <a
        href={`#/p/${project.id}`}
        className={`side-row ${active ? 'active' : ''} ${active && !activeChatId ? 'current' : ''}`}
        aria-current={active && !activeChatId ? 'page' : undefined}
        title={project.name}
      >
        <span className="side-icon">
          <ProjectIcon project={project} size={24} />
          {project.live === 'waiting' && <span className="side-badge" aria-label="Needs you" />}
        </span>
        <span className="side-label">{project.name}</span>
        {project.live === 'running' && <Spinner size={15} className="side-spin" label="Working" />}
        <Unread count={project.unread} className="side-unread" />
      </a>
      {chats.length > 0 && (
        <div className="side-chats">
          {chats.map((c) => (
            <SideChat key={c.id} chat={c} projectId={project.id} current={c.id === activeChatId} />
          ))}
          {all.length > chats.length && (
            <a href={`#/p/${project.id}`} className="side-chat side-all">
              All {all.length} chats
            </a>
          )}
        </div>
      )}
    </>
  );
}

/** A chat under its project: right click or long press to rename or delete it. */
function SideChat({ chat: c, projectId, current }: { chat: ChatSummary; projectId: string; current: boolean }) {
  const menu = useChatMenuTrigger({ id: c.id, title: c.title, projectId });
  return (
    <a href={`#/c/${c.id}`} className={`side-chat ${current ? 'current' : ''}`} aria-current={current ? 'page' : undefined} {...menu}>
      <span className="one-line">{c.title}</span>
      {c.status === 'running' && <Spinner size={13} className="side-spin" label="Working" />}
      {c.status === 'waiting' && <span className="side-dot" aria-label="Needs you" />}
      {!current && <Unread count={c.unread} />}
    </a>
  );
}

/** Back on a phone: the previous screen when there is one, else the screen above. */
export function backTo(fallback: string) {
  return (e: React.MouseEvent) => {
    e.preventDefault();
    if (sessionStorage.getItem('cc:navigated')) window.history.back();
    else window.location.hash = fallback;
  };
}

/** The phone's top bar: back (or the brand on the overview), a title, actions and the menu. Hidden on desktop. */
export function TopBar({
  back,
  title,
  subtitle,
  actions,
}: {
  back?: { href: string; label: string };
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  const { openDrawer, live, projects } = useShell();
  const waiting = live?.some((r) => r.status === 'waiting');
  // Finished since you last looked, across every project: shown on the menu, where the drawer has them.
  const unread = projects?.reduce((n, p) => n + (p.unread ?? 0), 0) ?? 0;
  return (
    <header className="topbar">
      {back ? (
        <a href={back.href} onClick={backTo(back.href)} className="icon-btn topbar-back" aria-label={`Back to ${back.label}`}>
          <ChevronLeft size={26} strokeWidth={2.2} />
        </a>
      ) : (
        <a href="#/" className="topbar-brand" aria-label="Control centre overview">
          <Logo size={28} />
          <span className="brand-name">Control centre</span>
        </a>
      )}
      <div className="topbar-title">
        {title && <p className="topbar-h one-line">{title}</p>}
        {subtitle && <p className="topbar-sub one-line">{subtitle}</p>}
      </div>
      <div className="topbar-actions">
        {actions}
        <button
          type="button"
          className="icon-btn"
          onClick={openDrawer}
          aria-label={waiting ? 'Menu, something needs you' : unread ? `Menu, ${unread} new` : 'Menu'}
        >
          <Menu size={22} />
          {waiting ? <span className="menu-badge" aria-hidden /> : unread > 0 && <Unread count={unread} className="menu-unread" />}
        </button>
      </div>
    </header>
  );
}

/** The desktop's way up a level, above a page's title. Hidden on a phone, where the top bar has Back. */
export function Crumb({ href, label }: { href: string; label: string }) {
  return (
    <a href={href} className="crumb">
      <ArrowLeft size={15} strokeWidth={2.2} /> {label}
    </a>
  );
}
