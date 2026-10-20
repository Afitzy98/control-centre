import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, usePolled } from '../api';
import { ChevronRight } from 'lucide-react';
import { Dots, Markdown, ProjectIcon, SelectPill, Skeleton } from '../components';
import { CallBar, carryCall, takeCall } from '../Call';
import { Composer } from '../Composer';
import { modelName, useModels } from '../models';
import { Crumb, TopBar, useShell } from '../shell';
import { ApprovalSheet, BlockView, buildTranscript, SentImages } from '../transcript';
import type { Chat, ChatEvent, Project, Run, RunStatus } from '../types';
import { isLive, PROFILE_LABEL, STATUS_LABEL, timeAgo } from '../util';

/** What the model is writing now, before it's stored: a summary of its thinking, or the text itself. */
export interface Draft {
  key: string;
  kind: 'thinking' | 'text';
  text: string;
  at: number;
}

interface TransientEvent {
  transient: true;
  type: 'text_delta' | 'thinking';
  key: string;
  offset: number;
  text: string;
  runId: string;
  at: number;
}

// A stored event that completes or ends what was being streamed.
const SETTLES = new Set(['text', 'tool_use', 'result', 'error', 'end']);

/**
 * Every event in the chat, live, plus each run's draft. Stored events come with ids, and
 * EventSource sends Last-Event-ID when it reconnects, so none is missed or repeated. Drafts are
 * built from unstored deltas: each says where its text starts, so after a reconnect the server's
 * snapshot of the block and any repeated delta merge without doubling text.
 */
function useChatEvents(id: string) {
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());

  useEffect(() => {
    setEvents([]);
    setDrafts(new Map());
    const working = new Map<string, Draft>();
    let frame = 0;
    // Deltas arrive many times a second: show them once per frame.
    const flush = () => {
      frame = 0;
      setDrafts(new Map(working));
    };
    const schedule = () => (frame ||= requestAnimationFrame(flush));

    const source = new EventSource(`/api/chats/${id}/events`);
    source.onmessage = (msg) => {
      const data = JSON.parse(msg.data) as ChatEvent | TransientEvent;
      if ('transient' in data) {
        let draft = working.get(data.runId);
        if (!draft || draft.key !== data.key) {
          draft = { key: data.key, kind: data.type === 'text_delta' ? 'text' : 'thinking', text: '', at: data.at };
          working.set(data.runId, draft);
        }
        const end = data.offset + data.text.length;
        if (data.offset <= draft.text.length && end > draft.text.length) {
          draft.text += data.text.slice(draft.text.length - data.offset);
        }
        schedule();
        return;
      }
      const event = data;
      if (SETTLES.has(event.type) && working.delete(event.runId)) schedule();
      setEvents((prev) => (prev.length && prev[prev.length - 1].id >= event.id ? prev : [...prev, event]));
    };
    return () => {
      source.close();
      cancelAnimationFrame(frame);
    };
  }, [id]);

  return { events, drafts };
}

/** The current time, ticking every second while `on`. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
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
  const { events, drafts } = useChatEvents(id);
  const [carried] = useState(() => takeCall(id));
  const [calling, setCalling] = useState(carried);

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

  // What the model is doing between stored events: writing (the draft), thinking, or running a tool.
  const draft = active ? drafts.get(last.runId) : undefined;
  const toolRunning = !!last && last.blocks.some((b) => b.kind === 'tools' && b.tools.some((t) => t.output === undefined));
  const since = last?.events[last.events.length - 1]?.at;
  // Still open after its result: the agent finished its turn and is waiting on work it started in
  // the background, to be woken when that finishes. Nothing is thinking or spending meanwhile.
  const waiting = !!last && [...last.events].reverse().find((e) => SETTLES.has(e.type) || e.type === 'user_message_delivered')?.type === 'result';
  const now = useNow(active && !pending);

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
          const promptData = run.events.find((e) => e.type === 'prompt')?.data;
          const prompt = promptData?.prompt as string | undefined;
          const images = promptData?.images as string[] | undefined;
          const info = chat?.runs.find((r) => r.id === run.runId);
          const status = statusOf(run.events, info);
          const live = run === last && active;
          const cutOff = !live && (status === 'stopped' || status === 'interrupted');
          return (
            <section className="turn" key={run.runId}>
              {images?.length ? <SentImages ids={images} /> : null}
              {prompt && !(images?.length && prompt === 'Image') && <p className="bubble">{prompt}</p>}
              {run.blocks.map((block) => (
                <BlockView key={block.key} block={block} base={base} live={live} chatId={id} />
              ))}
              {cutOff && <p className="turn-note">{STATUS_LABEL[status!]}</p>}
            </section>
          );
        })}
        {active &&
          (pending ? (
            <p className="working waiting" aria-live="polite">
              Waiting for you
            </p>
          ) : (
            <LiveOutput draft={draft} since={since} now={now} toolRunning={toolRunning} waiting={waiting} />
          ))}
      </div>

      {/* A call takes the whole screen, like a phone call: the chat carries on underneath. */}
      {calling && (
        <CallBar
          events={events}
          drafts={drafts}
          active={active}
          pending={pending && { runId: last.runId, approval: pending }}
          base={base}
          carried={carried}
          title={title}
          onSend={async (text) => {
            try {
              await api(`/chats/${id}/messages`, { body: { text, voice: true, fast: true } });
            } catch (e) {
              // A server still on a build from before this route: reply the older way, as below.
              if (!(e instanceof ApiError && e.status === 404 && e.message === 'Not found')) throw e;
              await api(`/runs`, { body: { chatId: id, prompt: text, voice: true, fast: true } });
            }
            follow();
          }}
          onEnd={() => setCalling(false)}
        />
      )}

      <div className={`dock ${pending && !calling ? 'with-approval' : ''}`}>
        {pending && !calling && <ApprovalSheet runId={last.runId} approval={pending} base={base} pendingCount={last.pendingApprovals.length} />}
        {chat && lastRun && !calling && (
          <Composer
            key={id}
            draftKey={`cc:draft:chat:${id}`}
            profile={lastRun.profile}
            model={lastRun.model}
            effort={lastRun.effort}
            fast={Boolean(lastRun.fast)}
            placeholder={pending ? 'Add a message, then allow or deny' : active ? 'Message the agent' : 'Reply, or ask for something else'}
            working={active}
            onStop={() => api(`/runs/${last.runId}/stop`, { method: 'POST' })}
            onCall={() => setCalling(true)}
            onSend={async ({ prompt, images, profile, model, effort, fast }) => {
              // Joins the running agent at its next step, or starts the chat's next run.
              try {
                await api(`/chats/${id}/messages`, { body: { text: prompt, images, profile, model, effort, fast } });
              } catch (e) {
                // A server still on a build from before this route (its restart is waiting on a
                // run) answers with the catch-all 404; reply the older way, as a follow-up run.
                if (!(e instanceof ApiError && e.status === 404 && e.message === 'Not found')) throw e;
                await api(`/runs`, { body: { chatId: id, prompt, images, profile, model, effort } });
              }
              follow();
            }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The model at work, live: its text as it's written, or a quiet line while it thinks (with the
 * summary of its thinking, collapsed) or runs a tool, counting the seconds since its last step.
 */
function LiveOutput({
  draft,
  since,
  now,
  toolRunning,
  waiting,
}: {
  draft?: Draft;
  since?: number;
  now: number;
  toolRunning: boolean;
  waiting: boolean;
}) {
  if (draft?.kind === 'text' && draft.text) {
    return (
      <div className="live-text" aria-live="off">
        <Markdown text={draft.text} />
      </div>
    );
  }
  const seconds = since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
  const elapsed = seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  if (!draft && waiting) {
    return (
      <p className="working" aria-live="polite">
        <Dots />
        Waiting on background work. The agent picks up when it finishes
        <span className="working-time">{elapsed}</span>
      </p>
    );
  }
  const line = (
    <>
      <Dots />
      {draft || !toolRunning ? 'Thinking…' : 'Working…'}
      <span className="working-time">{elapsed}</span>
    </>
  );
  if (draft?.kind === 'thinking' && draft.text) {
    return (
      <details className="working thinking">
        <summary>
          {line}
          <ChevronRight size={14} className="thinking-chev" aria-hidden />
        </summary>
        <p className="thinking-text">{draft.text}</p>
      </details>
    );
  }
  return (
    <p className="working" aria-live="polite">
      {line}
    </p>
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

const NO_DRAFTS: ReadonlyMap<string, Draft> = new Map();

export function NewChatPage({ projectId }: { projectId: string }) {
  const { data: project, error } = usePolled<Project>(`/projects/${projectId}`, 0);
  const { projects } = useShell();
  const [calling, setCalling] = useState(false);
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
      {project && calling && (
        <CallBar
          events={[]}
          drafts={NO_DRAFTS}
          active={false}
          title={project.general ? 'General' : project.name}
          onSend={async (text) => {
            // Calls always use fast mode: a quick answer matters more on the phone.
            const run = await api<Run>('/runs', { body: { projectId, prompt: text, voice: true, fast: true } });
            // The call carries on in the new chat.
            carryCall(run.chat_id);
            window.location.replace(`#/c/${run.chat_id}`);
          }}
          onEnd={() => setCalling(false)}
        />
      )}
      <div className="dock">
        {project && !calling && (
          <Composer
            key={projectId}
            onCall={() => setCalling(true)}
            draftKey={`cc:draft:new:${projectId}`}
            profile={project.profile}
            model={project.model}
            placeholder={project.general ? 'Ask anything' : 'Describe the task'}
            autoFocus
            suggestions={project.general ? SUGGESTIONS.general : SUGGESTIONS.project}
            onSend={async ({ prompt, images, profile, model, effort, fast }) => {
              const run = await api<Run>('/runs', { body: { projectId, prompt, images, profile, model, effort, fast } });
              // Replace, so Back from the chat returns to the project rather than this empty screen.
              window.location.replace(`#/c/${run.chat_id}`);
            }}
          />
        )}
      </div>
    </div>
  );
}
