import { MessageSquare, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, usePolled } from '../api';
import { BackBar, Empty, Skeleton } from '../components';
import { Composer } from '../Composer';
import { ApprovalSheet, BlockView, buildTranscript } from '../transcript';
import type { Chat, ChatEvent, Project, Run, RunStatus } from '../types';
import { isLive, STATUS_LABEL } from '../util';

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
function useStickToBottom(deps: unknown[], live: boolean) {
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

  // Content can also grow without new events (fonts, the dock changing), so follow size while live.
  useEffect(() => {
    if (!live) return;
    const observer = new ResizeObserver(() => stick.current && toBottom());
    observer.observe(document.body);
    return () => observer.disconnect();
  }, [live]);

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

  const follow = useStickToBottom([events.length, pending?.approvalId, active], active);

  if (error) {
    return (
      <>
        <BackBar fallback="#/" label="Home" />
        <p className="error-text pad">{error}</p>
      </>
    );
  }

  const base = chat?.project_path;

  return (
    <div className="chat">
      <BackBar fallback={chat ? `#/p/${chat.project_id}` : '#/'} label={chat?.project_name ?? 'Back'} />

      <div className="thread">
        {!events.length && <Skeleton rows={2} />}
        {turns.map((run) => {
          const prompt = run.events.find((e) => e.type === 'prompt')?.data.prompt as string | undefined;
          const info = chat?.runs.find((r) => r.id === run.runId);
          const status = statusOf(run.events, info);
          const cutOff = !(run === last && active) && (status === 'stopped' || status === 'interrupted');
          return (
            <section className="turn" key={run.runId}>
              {prompt && <p className="bubble">{prompt}</p>}
              {run.blocks.map((block) => (
                <BlockView key={block.key} block={block} base={base} />
              ))}
              {cutOff && <p className="turn-note">{STATUS_LABEL[status!]}</p>}
            </section>
          );
        })}
        {active && !pending && (
          <div className="typing" aria-live="polite" aria-label="Working">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>

      <div className="dock">
        {pending ? (
          <ApprovalSheet runId={last.runId} approval={pending} base={base} pendingCount={last.pendingApprovals.length} />
        ) : active ? (
          <WorkingBar runId={last.runId} />
        ) : chat && lastRun ? (
          <Composer
            key={lastRun.id}
            profile={lastRun.profile}
            model={lastRun.model}
            placeholder="Reply"
            onSend={async ({ prompt, profile, model }) => {
              await api<Run>('/runs', { body: { projectId: chat.project_id, chatId: id, prompt, profile, model } });
              follow();
            }}
          />
        ) : null}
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

function WorkingBar({ runId }: { runId: string }) {
  const [stopping, setStopping] = useState(false);
  return (
    <div className="workingbar">
      <span className="workingbar-label">{stopping ? 'Stopping…' : 'Agent is working'}</span>
      <button
        className="btn btn-small btn-stop"
        disabled={stopping}
        onClick={async () => {
          setStopping(true);
          await api(`/runs/${runId}/stop`, { method: 'POST' }).catch(() => setStopping(false));
        }}
      >
        <Square size={12} fill="currentColor" /> Stop
      </button>
    </div>
  );
}

/** A chat with no messages yet. Sending starts it and swaps this screen for the chat. */
export function NewChatPage({ projectId }: { projectId: string }) {
  const { data: project, error } = usePolled<Project>(`/projects/${projectId}`, 0);

  return (
    <div className="chat">
      <BackBar fallback={`#/p/${projectId}`} label={project?.name ?? 'Back'} />
      <div className="thread">
        {error && <p className="error-text">{error}</p>}
        {project && (
          <Empty icon={<MessageSquare size={28} />} title={`New chat in ${project.name}`}>
            <p>{project.general ? 'Ask anything, or check on something on your Mac.' : 'The agent starts in this project’s folder.'}</p>
          </Empty>
        )}
      </div>
      <div className="dock">
        {project && (
          <Composer
            profile={project.profile}
            model={project.model}
            placeholder="What should the agent do?"
            autoFocus
            onSend={async ({ prompt, profile, model }) => {
              const run = await api<Run>('/runs', { body: { projectId, prompt, profile, model } });
              // Replace, so Back from the chat returns to the project rather than this empty screen.
              window.location.replace(`#/c/${run.chat_id}`);
            }}
          />
        )}
      </div>
    </div>
  );
}
