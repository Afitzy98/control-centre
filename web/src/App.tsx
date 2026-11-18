import { useEffect, useState } from 'react';
import { api } from './api';
import { AddProject } from './pages/AddProject';
import { ChatPage, NewChatPage } from './pages/ChatPage';
import { Home } from './pages/Home';
import { Login } from './pages/Login';
import { ProjectPage } from './pages/ProjectPage';
import { ProjectSettingsPage } from './pages/ProjectSettings';
import { TaskPage } from './pages/TaskPage';
import { TasksPage } from './pages/TasksPage';
import { ShellProvider, TopBar } from './shell';
import type { Run } from './types';
import { ChatMenuHost } from './ChatMenu';
import { LightboxHost } from './Lightbox';
import { MessagesPage, ThreadPage } from './Messages';
import { Banners } from './Update';

function useHashRoute(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const onChange = () => {
      sessionStorage.setItem('cc:navigated', '1');
      setParts(read());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return parts;
}

/** Old run links (#/r/:id) open the chat the run belongs to. */
function RunRedirect({ id }: { id: string }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Run>(`/runs/${id}`).then(
      (run) => window.location.replace(`#/c/${run.chat_id}`),
      (e) => setError(e.message),
    );
  }, [id]);
  return (
    <div className="page">
      <TopBar back={{ href: '#/', label: 'Overview' }} />
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [tokenLogin, setTokenLogin] = useState(true);
  const route = useHashRoute();

  useEffect(() => {
    api<{ authed: boolean; tokenLogin: boolean }>('/me').then(
      (r) => {
        setAuthed(r.authed);
        setTokenLogin(r.tokenLogin);
      },
      () => setAuthed(false),
    );
    const onLoggedOut = () => setAuthed(false);
    window.addEventListener('cc:logged-out', onLoggedOut);
    return () => window.removeEventListener('cc:logged-out', onLoggedOut);
  }, []);

  useEffect(() => {
    if (route[0] === 'projects') window.location.replace('#/');
  }, [route]);

  if (authed === null) return null;
  if (!authed) return <Login tokenLogin={tokenLogin} onLogin={() => setAuthed(true)} />;

  const [section, id, sub] = route;
  let page;
  if (section === 'c' && id) page = <ChatPage key={id} id={id} />;
  else if (section === 'p' && id && sub === 'new') page = <NewChatPage key={route.join('/')} projectId={id} taskRef={route[3]} />;
  else if (section === 'p' && id && sub === 'settings') page = <ProjectSettingsPage key={id} id={id} />;
  else if (section === 'p' && id) page = <ProjectPage key={id} id={id} />;
  else if (section === 'r' && id) page = <RunRedirect key={id} id={id} />;
  else if (section === 'add') page = <AddProject />;
  else if (section === 'tasks') page = <TasksPage key={id ?? 'all'} projectId={id ?? null} />;
  else if (section === 'messages' && id && sub) page = <ThreadPage key={`${id}/${sub}`} a={id} b={sub} />;
  else if (section === 'messages') page = <MessagesPage />;
  else if (section === 't' && id && sub) page = <TaskPage key={`${id}/${sub}`} projectId={id} taskRef={sub} />;
  else page = <Home />;

  return (
    <ShellProvider route={route}>
      <main className="main">
        <Banners />
        {page}
      </main>
      <LightboxHost />
      <ChatMenuHost />
    </ShellProvider>
  );
}
