import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, usePolled } from '../api';
import { Dots, ProjectIcon, SelectPill, Skeleton } from '../components';
import { Composer } from '../Composer';
import { modelName, useModels } from '../models';
import { Crumb, TopBar, useShell } from '../shell';
import { ApprovalSheet, BlockView, buildTranscript } from '../transcript';
import type { Chat, ChatEvent, Project, Run, RunStatus } from '../types';
import { isLive, PROFILE_LABEL, STATUS_LABEL, timeAgo } from '../util';

/** Every event in the chat, live. The stream stays open because follow-ups join it. */
function useChatEvents(id: string) {
  const [events, setEvents] = useState<ChatEvent[]>([]);

  useEffect(() => {
    setEvents([]);
    // EventSource reconnects by itself and sends Last-Event-ID, so nothing is missed or repeated.
    const source = new EventSource(`/api/chats/${id}/events`);
    source.onmessage = (msg) => {
      const event = JSON.parse(msg.data) as ChatEvent;
      setEvents((prev) => (prev.length && prev[prev.length - 1].id >= event.id ? prev : [...prev, event]));
    };
    return () => source.close();
  }, [id]);

  return events;
}

/**
 * Keeps the page scrolled to the bottom while you're near it: on open, and as output arrives.
 * Scrolling up to read stops it; `follow()` turns it back on.
 */
function useStickToBottom(deps: unknown[]) {
  const stick = useRef(true);
  const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

  useEffect(() => {
    const onScroll = () => {
      stick.current = window.innerHeight + window.scrollY > document.documentElement.scrollHeight - 160;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    if (stick.current) toBottom();
  }, deps);

  // Content can also grow without new events (fonts, the usage pills arriving, the dock
  // changing), so keep following size while you're at the bottom.
  useEffect(() => {
    const observer = new ResizeObserver(() => stick.current && toBottom());
    observer.observe(document.body);
    return () => observer.disconnect();
  }, []);

  return () => {
    stick.current = true;
    toBottom();
  };
}

export function ChatPage({ id }: { id: string }) {
  const [chat, setChat] = useState<Chat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const events = useChatEvents(id);

  const turns = useMemo(() => {
    const byRun = new Map<string, ChatEvent[]>();
    for (const e of events) {
      const list = byRun.get(e.runId);
      if (list) list.push(e);
      else byRun.set(e.runId, [e]);
    }
    return [...byRun.entries()].map(([runId, runEvents]) => ({ runId, events: runEvents, ...buildTranscript(runEvents) }));
  }, [events]);

  // Refresh the chat's runs whenever a run joins, changes status or ends.
  const changes = events.filter((e) => e.type === 'status' || e.type === 'end' || e.type === 'prompt').length;
  useEffect(() => {
    api<Chat>(`/chats/${id}`).then(setChat, (e) => setError(e.message));
  }, [id, changes]);

  const last = turns[turns.length - 1];
  const lastInfo = chat?.runs.find((r) => r.id === last?.runId);
  const lastStatus = last && statusOf(last.events, lastInfo);
  // A run not yet in `chat` has only just started. One that isn't active on the server
  // without an end event was cut off by a restart.
  const active =
    !!last && !last.events.some((e) => e.type === 'end') && (lastInfo ? lastInfo.active : true) && isLive(lastStatus ?? 'running');
  const pending = active ? last.pendingApprovals[0] : undefined;
  const lastRun = chat?.runs[chat.runs.length - 1];

  const follow = useStickToBottom([events.length, pending?.approvalId, active]);

  const { noteChat } = useShell();
  const models = useModels();
  useEffect(() => {
    if (chat) noteChat(chat.id, chat.project_id);
  }, [chat?.id, chat?.project_id]);

  const back = chat ? { href: `#/p/${chat.project_id}`, label: chat.project_name } : { href: '#/', label: 'Overview' };

  if (error) {
    return (
      <div className="page">
        <TopBar back={back} />
        <p className="error-text">{error}</p>
      </div>
    );
  }

  const base = chat?.project_path;
  const first = chat?.runs[0];
  const title = first?.prompt ?? (events.find((e) => e.type === 'prompt')?.data.prompt as string | undefined) ?? '';
  const started = first && `Started ${timeAgo(first.created_at).replace(/^now$/, 'just now')}`;
  // The model the latest run actually used, as its init event reported it.
  const ranWith = [...events].reverse().find((e) => e.type === 'init')?.data.model as string | undefined;

  return (
    <div className="chat">
      <TopBar back={back} title={title} subtitle={chat && [chat.project_name, started].join(' · ')} />

      <div className="thread">
        <header className="chat-head">
          <Crumb {...back} />
          <h1 className="clamp-2">{title}</h1>
          {chat && lastRun && (
            <p className="page-meta">
              {chat.project_name} · {started} · {PROFILE_LABEL[lastRun.profile].name}
              {ranWith && ` · ${modelName(ranWith, models)}`}
            </p>
          )}
        </header>

        {!events.length && <Skeleton rows={2} />}
        {turns.map((run) => {
          const prompt = run.events.find((e) => e.type === 'prompt')?.data.prompt as string | undefined;
          const info = chat?.runs.find((r) => r.id === run.runId);
          const status = statusOf(run.events, info);
          const live = run === last && active;
          const cutOff = !live && (status === 'stopped' || status === 'interrupted');
          return (
            <section className="turn" key={run.runId}>
              {prompt && <p className="bubble">{prompt}</p>}
              {run.blocks.map((block) => (
                <BlockView key={block.key} block={block} base={base} live={live} chatId={id} />
              ))}
              {cutOff && <p className="turn-note">{STATUS_LABEL[status!]}</p>}
            </section>
          );
        })}
        {active && (
          <p className={`working ${pending ? 'waiting' : ''}`} aria-live="polite">
            {pending ? (
              'Waiting for you'
            ) : (
              <>
                <Dots />
                Working…
              </>
            )}
          </p>
        )}
      </div>

      <div className={`dock ${pending ? 'with-approval' : ''}`}>
        {pending && <ApprovalSheet runId={last.runId} approval={pending} base={base} pendingCount={last.pendingApprovals.length} />}
        {chat && lastRun && (
          <Composer
            profile={lastRun.profile}
            model={lastRun.model}
            effort={lastRun.effort}
            placeholder={pending ? 'Add a message, then allow or deny' : active ? 'Message the agent' : 'Reply, or ask for something else'}
            working={active}
            onStop={() => api(`/runs/${last.runId}/stop`, { method: 'POST' })}
            onSend={async ({ prompt, profile, model, effort }) => {
              // Joins the running agent at its next step, or starts the chat's next run.
              await api(`/chats/${id}/messages`, { body: { text: prompt, profile, model, effort } });
              follow();
            }}
          />
        )}
      </div>
    </div>
  );
}

/** A finished run's stored status is final; a live one's latest status event is newer than `chat`. */
function statusOf(events: ChatEvent[], info?: Run & { active: boolean }): RunStatus | undefined {
  if (info && !info.active) return info.status;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'status') return events[i].data.status as RunStatus;
  }
  return info?.status;
}

/** A chat with no messages yet. Sending starts it and swaps this screen for the chat. */
const SUGGESTIONS = {
  project: ['What changed recently, and is anything half done?', 'Review the uncommitted changes', 'Run the tests and fix what fails'],
  general: ['How much disk space is left?', 'What’s using the most memory right now?', 'Which of my repos have uncommitted work?'],
};

export function NewChatPage({ projectId }: { projectId: string }) {
  const { data: project, error } = usePolled<Project>(`/projects/${projectId}`, 0);
  const { projects } = useShell();
  const back = { href: `#/p/${projectId}`, label: project?.name ?? 'Project' };

  return (
    <div className="chat">
      <TopBar back={back} title="New chat" subtitle={project?.name} />
      <div className="thread">
        <Crumb {...back} />
        {error && <p className="error-text">{error}</p>}
        {project && (
          <div className="new-hero">
            <ProjectIcon project={project} size={56} />
            <h1>{project.general ? 'What do you need?' : 'What should the agent do?'}</h1>
            {projects && projects.length > 1 && (
              <SelectPill
                label="Project"
                className="project-pick"
                value={projectId}
                options={projects.map((p) => ({ value: p.id, label: p.general ? 'General' : p.name }))}
                onChange={(next) => window.location.replace(`#/p/${next}/new`)}
              />
            )}
            <p className="muted">
              {project.general
                ? 'Ask anything, or check on something on your Mac. The agent starts in your home folder.'
                : 'The agent starts in this project’s folder and follows its CLAUDE.md.'}
            </p>
          </div>
        )}
      </div>
      <div className="dock">
        {project && (
          <Composer
            profile={project.profile}
            model={project.model}
            placeholder={project.general ? 'Ask anything' : 'Describe the task'}
            autoFocus
            suggestions={project.general ? SUGGESTIONS.general : SUGGESTIONS.project}
            onSend={async ({ prompt, profile, model, effort }) => {
              const run = await api<Run>('/runs', { body: { projectId, prompt, profile, model, effort } });
              // Replace, so Back from the chat returns to the project rather than this empty screen.
              window.location.replace(`#/c/${run.chat_id}`);
            }}
          />
        )}
      </div>
    </div>
  );
}
