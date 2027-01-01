import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, refreshAll, usePolled } from '../api';
import { onlyAttachments } from '../attachments';
import { ChevronRight, Ellipsis, ListChecks } from 'lucide-react';
import { Dots, Markdown, ProjectIcon, SelectPill, Skeleton, Spinner } from '../components';
import { CallBar, carryCall, takeCall } from '../Call';
import { openChatMenu } from '../ChatMenu';
import { Composer } from '../Composer';
import { ContextPill } from '../Context';
import { AddressChip, AgentBubble, AgentStatus, agentStatuses, PausedBanner } from '../Messages';
import { modelName, useModels } from '../models';
import { Crumb, TopBar, useShell } from '../shell';
import { ApprovalSheet, BlockView, buildTranscript, SentAttachments } from '../transcript';
import type { Chat, ChatEvent, ContextReading, Project, Run, RunStatus, Task } from '../types';
import { taskHref, taskLabel } from '../Tasks';
import { isLive, PROFILE_LABEL, STATUS_LABEL, timeAgo } from '../util';
import { useMachine } from '../machine';
import { showStatsFor } from '../MacStats';
import { MachineIcon } from '../MachinePicker';
import { setChatMachine, useMachines } from '../machines';

/** What the model is writing now, before it's stored: a summary of its thinking, or the text itself. */
export interface Draft {
  key: string;
  kind: 'thinking' | 'text';
  text: string;
  at: number;
}

interface TransientEvent {
  transient: true;
  type: 'text_delta' | 'thinking' | 'background_output';
  key: string;
  offset: number;
  text: string;
  runId: string;
  at: number;
}

// A stored event that completes or ends what was being streamed.
const SETTLES = new Set(['text', 'tool_use', 'result', 'error', 'end', 'compacted']);

/**
 * The chat's latest runs' events, live, plus each run's draft; earlier runs load on request.
 * Stored events come with ids, and EventSource sends Last-Event-ID when it reconnects, so none is
 * missed or repeated. Drafts are built from unstored deltas: each says where its text starts, so
 * after a reconnect the server's snapshot of the block and any repeated delta merge without
 * doubling text.
 */
function useChatEvents(id: string) {
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  // The latest lines of each background command, by task id: whole each time, never stored.
  const [outputs, setOutputs] = useState<ReadonlyMap<string, string>>(new Map());
  // Whether the replay has arrived: until then nothing is drawn, so the chat opens whole, at its end.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setEvents([]);
    setDrafts(new Map());
    setOutputs(new Map());
    setReady(false);
    const working = new Map<string, Draft>();
    const tails = new Map<string, string>();
    // Stored events not drawn yet: the whole replay until it's caught up, then whatever came this frame.
    let incoming: ChatEvent[] = [];
    let caughtUp = false;
    let frame = 0;
    // Deltas arrive many times a second, and stored events in bursts: show them once per frame.
    const flush = () => {
      frame = 0;
      if (incoming.length) {
        const batch = incoming;
        incoming = [];
        setEvents((prev) => {
          const after = prev.length ? prev[prev.length - 1].id : 0;
          const fresh = batch.filter((e) => e.id > after);
          return fresh.length ? [...prev, ...fresh] : prev;
        });
      }
      setDrafts(new Map(working));
      setOutputs(new Map(tails));
    };
    const schedule = () => caughtUp && (frame ||= requestAnimationFrame(flush));
    const catchUp = () => {
      if (caughtUp) return;
      caughtUp = true;
      flush();
      setReady(true);
    };
    // A server that never says it's caught up still gets drawn.
    const fallback = setTimeout(catchUp, 4000);

    // A long chat opens on its latest runs: earlier ones load from /history when asked for.
    const source = new EventSource(`/api/chats/${id}/events?recent=1`);
    source.onmessage = (msg) => {
      const data = JSON.parse(msg.data) as ChatEvent | TransientEvent;
      if ('transient' in data && data.type === 'background_output') {
        tails.set(data.key, data.text);
        schedule();
        return;
      }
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
      if (SETTLES.has(event.type)) working.delete(event.runId);
      incoming.push(event);
      schedule();
    };
    source.addEventListener('ready', catchUp);
    return () => {
      source.close();
      clearTimeout(fallback);
      cancelAnimationFrame(frame);
    };
  }, [id]);

  /** Loads the runs before this one, with all their events, in among what's there. */
  async function loadEarlier(beforeRunId: string) {
    const { events: older } = await api<{ events: ChatEvent[] }>(`/chats/${id}/history?before=${encodeURIComponent(beforeRunId)}`);
    setEvents((prev) => {
      const have = new Set(prev.map((e) => e.id));
      return [...older.filter((e) => !have.has(e.id)), ...prev].sort((a, b) => a.id - b.id);
    });
  }

  return { events, drafts, outputs, ready, loadEarlier };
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
 * Only scrolling up by hand stops it (content growing, a picture loading, doesn't), and getting
 * back to the bottom or `follow()` turns it back on.
 */
function useStickToBottom(deps: unknown[]) {
  const stick = useRef(true);
  const byHand = useRef(0);
  const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

  useEffect(() => {
    const touched = () => (byHand.current = Date.now());
    const onScroll = () => {
      const gap = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
      if (gap < 80) stick.current = true;
      // A fling keeps scrolling after the finger lifts.
      else if (Date.now() - byHand.current < 1500) stick.current = false;
    };
    const hand = ['wheel', 'touchmove', 'keydown', 'mousedown'] as const;
    for (const type of hand) window.addEventListener(type, touched, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      for (const type of hand) window.removeEventListener(type, touched);
      window.removeEventListener('scroll', onScroll);
    };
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
  const { events, drafts, outputs, ready, loadEarlier } = useChatEvents(id);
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

  // Refresh the chat's runs whenever a run joins, changes status or ends, or messaging with another chat pauses or resumes.
  const changes = events.filter((e) => ['status', 'end', 'prompt', 'agent_paused', 'agent_resumed'].includes(e.type)).length;
  // What became of the messages it sent other chats.
  const statuses = useMemo(() => agentStatuses(events), [events]);
  // And when it's renamed (refreshAll), so its new name shows.
  const [renamed, setRenamed] = useState(0);
  useEffect(() => {
    const bump = () => setRenamed((n) => n + 1);
    window.addEventListener('cc:refresh', bump);
    return () => window.removeEventListener('cc:refresh', bump);
  }, []);
  useEffect(() => {
    api<Chat>(`/chats/${id}`).then(setChat, (e) => setError(e.message));
  }, [id, changes, renamed]);

  const last = turns[turns.length - 1];
  const lastInfo = chat?.runs.find((r) => r.id === last?.runId);
  const lastStatus = last && statusOf(last.events, lastInfo);
  // A run not yet in `chat` has only just started. One that isn't active on the server
  // without an end event was cut off by a restart.
  const active =
    !!last && !last.events.some((e) => e.type === 'end') && (lastInfo ? lastInfo.active : true) && isLive(lastStatus ?? 'running');
  const pending = active ? last.pendingApprovals[0] : undefined;
  const lastRun = chat?.runs[chat.runs.length - 1];
  // Claude's safeguards flagged the session the chat was on, so resuming it can only fail again.
  const flagged = !active && !!last?.blocks.some((b) => b.kind === 'flagged');
  // Rephrase puts your last message back in the box (unless you've started another) and redraws it.
  const [rephrasing, setRephrasing] = useState(0);
  const draftKey = `cc:draft:chat:${id}`;
  const rephrase = () => {
    const said = last?.events.find((e) => e.type === 'prompt')?.data.prompt as string | undefined;
    if (said && !localStorage.getItem(draftKey)?.trim()) localStorage.setItem(draftKey, said);
    setRephrasing((n) => n + 1);
  };

  const follow = useStickToBottom([events.length, ready, pending?.approvalId, active]);

  // What the model is doing between stored events: writing (the draft), thinking, or running a tool.
  const draft = active ? drafts.get(last.runId) : undefined;
  const toolRunning = !!last && last.blocks.some((b) => b.kind === 'tools' && b.tools.some((t) => t.output === undefined));
  const since = last?.events[last.events.length - 1]?.at;
  const phase = last && [...last.events].reverse().find((e) => SETTLES.has(e.type) || e.type === 'user_message_delivered' || e.type === 'compacting');
  // Summarising the conversation to free up context: after a long turn, when asked, or at the limit.
  const compacting = active && phase?.type === 'compacting';
  // Still open after its result: the agent finished its turn and is waiting on work it started in
  // the background, to be woken when that finishes. Nothing is thinking or spending meanwhile.
  const waiting = phase?.type === 'result' || (phase?.type === 'compacted' && phase.data.trigger !== 'limit');
  const now = useNow(active && !pending);
  // What Claude Code is running in the background for the agent, as it last said.
  const background = ((last && [...last.events].reverse().find((e) => e.type === 'background')?.data.tasks) ?? []) as { id?: string; description: string }[];

  // How full the context is: the latest reading in what's loaded, else the chat's last one.
  const context = ([...events].reverse().find((e) => e.type === 'context')?.data as ContextReading | undefined) ?? chat?.context ?? null;

  // Earlier runs not loaded yet. Loading them keeps your place: the distance from the bottom.
  const earlier = chat && turns.length ? Math.max(0, chat.runs.findIndex((r) => r.id === turns[0].runId)) : 0;
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const anchor = useRef<number | null>(null);
  // Scrolling near the top loads them, as chat apps do; the button is there if that can't.
  const earlierRef = useRef<HTMLButtonElement>(null);
  const showEarlierRef = useRef(showEarlier);
  showEarlierRef.current = showEarlier;
  useEffect(() => {
    const el = earlierRef.current;
    if (!ready || !el || loadingEarlier) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && showEarlierRef.current(), {
      rootMargin: '600px 0px 0px 0px',
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ready, earlier > 0, loadingEarlier]);
  useLayoutEffect(() => {
    if (anchor.current === null) return;
    window.scrollTo(0, document.documentElement.scrollHeight - anchor.current);
    anchor.current = null;
  }, [events]);
  async function showEarlier() {
    if (!turns.length || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      anchor.current = document.documentElement.scrollHeight - window.scrollY;
      await loadEarlier(turns[0].runId);
    } catch (e) {
      anchor.current = null;
      setError((e as Error).message);
    } finally {
      setLoadingEarlier(false);
    }
  }

  // Looking at the chat reads it: on opening, when a reply lands or a run ends while it's open, and on coming back to the tab.
  const ends = events.filter((e) => e.type === 'result' || e.type === 'end').length;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mark = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      // Replaying the chat brings many ends at once: say it once they've arrived.
      timer = setTimeout(() => api(`/chats/${id}/seen`, { method: 'POST' }).then(refreshAll, () => {}), 400);
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', mark);
    };
  }, [id, ends]);

  // The machine your next message goes to: where the chat last ran, until you pick another. A
  // pick while the agent works moves the chat once its turn ends (the server ends that run).
  const [picked, setPicked] = useState<string | null>(null);
  const runsOn = picked ?? chat?.machine ?? 'local';
  // The stats panel and voice transcription follow the machine doing this chat's work.
  useEffect(() => {
    showStatsFor(runsOn);
    setChatMachine(runsOn);
    return () => setChatMachine('local');
  }, [runsOn]);
  const machines = useMachines();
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
  const title = chat?.title ?? first?.prompt ?? (events.find((e) => e.type === 'prompt')?.data.prompt as string | undefined) ?? '';
  const openMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!chat) return;
    const r = e.currentTarget.getBoundingClientRect();
    openChatMenu({ id: chat.id, title, projectId: chat.project_id }, { x: r.right - 220, y: r.bottom + 4 });
  };
  const openMessaging = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!chat) return;
    const r = e.currentTarget.getBoundingClientRect();
    openChatMenu({ id: chat.id, title, projectId: chat.project_id }, { x: r.left, y: r.bottom + 4 }, 'messages');
  };
  const more = (
    <button type="button" className="icon-btn" onClick={openMenu} aria-label="Rename or delete this chat" disabled={!chat}>
      <Ellipsis size={22} />
    </button>
  );
  const started = first && `Started ${timeAgo(first.created_at).replace(/^now$/, 'just now')}`;
  // The model the latest run actually used, as its init event reported it.
  const ranWith = [...events].reverse().find((e) => e.type === 'init')?.data.model as string | undefined;

  return (
    <div className="chat">
      <TopBar back={back} title={title} subtitle={chat && [chat.project_name, started].join(' · ')} actions={more} />

      <AgentStatus.Provider value={statuses}>
      <div className="thread">
        <header className="chat-head">
          <Crumb {...back} />
          <div className="chat-title">
            <h1 className="clamp-2">{title}</h1>
            {more}
          </div>
          {chat && lastRun && (
            <p className="page-meta">
              {chat.project_name} · {started} · {PROFILE_LABEL[lastRun.profile].name}
              {ranWith && ` · ${modelName(ranWith, models)}`}
            </p>
          )}
        </header>

        {chat && (
          <div className="chat-chips">
            {chat.task && (
              <a href={taskHref(chat.task)} className="task-chip">
                <ListChecks size={15} strokeWidth={2.4} /> {/^\d+$/.test(chat.task.ref) ? `Task #${chat.task.ref}` : 'From a task'}
              </a>
            )}
            <AddressChip messaging={chat.messaging} onOpen={openMessaging} />
          </div>
        )}
        {!ready && <Skeleton rows={2} />}
        {ready && earlier > 0 && (
          <button ref={earlierRef} type="button" className="btn btn-small earlier" onClick={showEarlier} disabled={loadingEarlier}>
            {loadingEarlier ? (
              <>
                <Spinner size={14} /> Loading earlier messages
              </>
            ) : (
              'Show earlier messages'
            )}
          </button>
        )}
        {ready && turns.map((run, i) => {
          const promptData = run.events.find((e) => e.type === 'prompt')?.data;
          // A run that only compacts has no message of yours to show.
          const prompt = promptData?.compact ? undefined : (promptData?.prompt as string | undefined);
          const images = promptData?.images as string[] | undefined;
          // Started by another chat's agent: its message, marked as such, not a bubble of yours.
          const agent = promptData?.agent as { id: string; from: string; fromChat: string; replyTo: string | null } | undefined;
          const info = chat?.runs.find((r) => r.id === run.runId);
          const status = statusOf(run.events, info);
          const live = run === last && active;
          const cutOff = !live && (status === 'stopped' || status === 'interrupted');
          // Ended to carry the chat onto the account its project is borrowing (server/src/switch.ts).
          const moved = run.events.find((e) => e.type === 'account_moved')?.data as { from: string; to: string; background?: number } | undefined;
          // Ended so your message could carry the chat onto another machine.
          const movedMachine = run.events.find((e) => e.type === 'machine_moved')?.data as { from: string; to: string; background?: number } | undefined;
          // Where it ran, when that's not where the run before it did (or, to start with, not this computer).
          const ranOn = (promptData?.machine as string | undefined) ?? '';
          const before = i > 0 ? (turns[i - 1].events.find((e) => e.type === 'prompt')?.data.machine ?? '') : earlier > 0 ? (chat?.runs[earlier - 1]?.machine ?? '') : '';
          const onMachine = promptData && ranOn !== before ? (ranOn ? 'Running on' : 'Back on') : null;
          return (
            <section className="turn" key={run.runId}>
              {(i > 0 || earlier > 0) && promptData && !promptData.resumedFrom && <p className="turn-note">New session. The agent has none of the chat above.</p>}
              {onMachine && (
                <p className="turn-note machine-note">
                  <MachineIcon local={!ranOn} size={13} /> {onMachine} {promptData.machineName}
                </p>
              )}
              {agent && (
                <p className="turn-badge">
                  Started by <a href={`#/c/${agent.fromChat}`}>{agent.from}</a>
                </p>
              )}
              {agent && prompt ? (
                <AgentBubble
                  note={{ id: agent.id, direction: 'in', peerChat: agent.fromChat, peerAddress: agent.from, body: prompt, replyTo: agent.replyTo, at: run.events[0]?.at ?? 0 }}
                />
              ) : null}
              {images?.length ? <SentAttachments ids={images} /> : null}
              {prompt && !agent && !(images?.length && onlyAttachments(prompt, images)) && <p className="bubble">{prompt}</p>}
              {run.blocks.map((block) => (
                <BlockView key={block.key} block={block} base={base} live={live} chatId={id} onRephrase={flagged && run === last ? rephrase : undefined} />
              ))}
              {moved && (
                <p className="turn-note">
                  Your message went to a new run on {moved.to}, which {moved.from} projects are borrowing.
                  {moved.background ? ' The background work here was stopped.' : ''}
                </p>
              )}
              {movedMachine && (
                <p className="turn-note">
                  Your message went to a new run on {movedMachine.to}.{movedMachine.background ? ` The background work on ${movedMachine.from} was stopped.` : ''}
                </p>
              )}
              {cutOff && <p className="turn-note">{status === 'interrupted' ? 'Interrupted by a restart. Reply to carry on.' : STATUS_LABEL[status!]}</p>}
            </section>
          );
        })}
        {ready && chat && <PausedBanner chatId={id} messaging={chat.messaging} onResumed={() => setRenamed((n) => n + 1)} />}
        {active && <BackgroundOutput tasks={background} outputs={outputs} />}
        {active &&
          (pending ? (
            <p className="working waiting" aria-live="polite">
              Waiting for you
            </p>
          ) : (
            <LiveOutput draft={draft} since={since} now={now} toolRunning={toolRunning} waiting={waiting} compacting={compacting} background={background} />
          ))}
      </div>
      </AgentStatus.Provider>

      {/* A call takes the whole screen, like a phone call: the chat carries on underneath. */}
      {calling && (
        <CallBar
          events={events}
          drafts={drafts}
          // Between turns, kept ready for the call: it's your turn, not the agent's.
          active={active && !waiting}
          pending={pending && { runId: last.runId, approval: pending }}
          chatId={id}
          account={chat?.account}
          base={base}
          carried={carried}
          title={title}
          onSend={async (text, cutOff) => {
            await api(`/chats/${id}/messages`, { body: { text, voice: true, cutOff, fresh: flagged } });
            follow();
          }}
          onEnd={() => setCalling(false)}
        />
      )}

      <div className={`dock ${pending && !calling ? 'with-approval' : ''}`}>
        {pending && !calling && <ApprovalSheet runId={last.runId} approval={pending} base={base} pendingCount={last.pendingApprovals.length} />}
        {chat && lastRun && !calling && (
          <Composer
            key={`${id}:${rephrasing}`}
            draftKey={draftKey}
            autoFocus={rephrasing > 0}
            profile={lastRun.profile}
            model={lastRun.model}
            effort={lastRun.effort}
            placeholder={pending ? 'Add a message, then allow or deny' : active ? 'Message the agent' : flagged ? 'Start a new session' : 'Reply, or ask for something else'}
            working={active}
            account={chat.account}
            onStop={() => api(`/runs/${last.runId}/stop`, { method: 'POST' })}
            onCall={() => setCalling(true)}
            extra={flagged ? undefined : <ContextPill chatId={id} reading={context} autoPercent={chat.autoCompactPercent} working={active && !waiting} compacting={compacting} />}
            machine={runsOn}
            onMachine={setPicked}
            machineNote={
              active && runsOn !== (lastRun.machine ?? 'local')
                ? `Your next message moves the chat to ${machines?.find((m) => m.id === runsOn)?.name ?? runsOn} once the agent's turn ends.`
                : undefined
            }
            onSend={async ({ prompt, images, profile, model, effort }) => {
              // Joins the running agent at its next step, or starts the chat's next run.
              // After a flag it's a new session, unless you've chosen another model to carry on with.
              const fresh = flagged && model === (lastRun.model ?? '');
              await api(`/chats/${id}/messages`, { body: { text: prompt, images, profile, model, effort, fresh, machine: runsOn } });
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
  compacting,
  background,
}: {
  draft?: Draft;
  since?: number;
  now: number;
  toolRunning: boolean;
  waiting: boolean;
  compacting: boolean;
  background: { description: string }[];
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
  if (compacting) {
    return (
      <p className="working" aria-live="polite">
        <Dots />
        Compacting the conversation, so it has room to carry on
        <span className="working-time">{elapsed}</span>
      </p>
    );
  }
  if (!draft && waiting) {
    const what = background.map((t) => t.description).filter(Boolean);
    return (
      <div className="working background" aria-live="polite">
        <Dots />
        <span>
          {what.length ? `Running in the background: ${what.join(', ')}.` : 'Waiting on background work.'} The agent picks up when it
          finishes, and you can message it meanwhile
        </span>
        <span className="working-time">{elapsed}</span>
      </div>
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

/** A small terminal per background command, following its latest lines while it runs. */
function BackgroundOutput({ tasks, outputs }: { tasks: { id?: string; description: string }[]; outputs: ReadonlyMap<string, string> }) {
  const shown = tasks.filter((t) => t.id && outputs.get(t.id));
  if (!shown.length) return null;
  return (
    <>
      {shown.map((t) => (
        <details className="bg-output" key={t.id} open>
          <summary>
            <Spinner size={13} />
            <span className="one-line">{t.description || 'Background command'}</span>
            <ChevronRight size={14} className="thinking-chev" aria-hidden />
          </summary>
          <Tail text={outputs.get(t.id!)!} />
        </details>
      ))}
    </>
  );
}

/** Output that keeps its newest line in view, unless you've scrolled up to read. */
function Tail({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={ref}
      className="bg-tail"
      onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
      }}
    >
      {text}
    </pre>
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

/** A new chat, in a project, or about one of its tasks (the agent is told what the task says). */
export function NewChatPage({ projectId, taskRef }: { projectId: string; taskRef?: string }) {
  const machine = useMachine();
  const { data: project, error: projectError } = usePolled<Project>(`/projects/${projectId}`, 0);
  const { data: task, error: taskError } = usePolled<Task>(taskRef ? `/tasks/${projectId}/${taskRef}` : null, 0);
  const { projects } = useShell();
  const [calling, setCalling] = useState(false);
  // Where it runs: this computer unless you pick another.
  const [runsOn, setPicked] = useState('local');
  const error = projectError ?? taskError;
  const back = task ? { href: taskHref(task), label: 'Task' } : { href: `#/p/${projectId}`, label: project?.name ?? 'Project' };
  // Started from a task, the box starts with a line naming it (the chat's title), to send or add to.
  const draftKey = taskRef ? `cc:draft:task:${projectId}:${taskRef}` : `cc:draft:new:${projectId}`;
  if (task && localStorage.getItem(draftKey) === null) {
    localStorage.setItem(draftKey, `Work on ${taskLabel(task) ? `${taskLabel(task)}: ` : 'this task: '}${task.title}`);
  }

  return (
    <div className="chat">
      <TopBar back={back} title="New chat" subtitle={project?.name} />
      <div className="thread">
        <Crumb {...back} />
        {error && <p className="error-text">{error}</p>}
        {project && task && (
          <div className="new-hero">
            <ProjectIcon project={project} size={56} />
            <h1>Start on this task</h1>
            <a href={taskHref(task)} className="task-card">
              <span className="task-card-kicker">
                {project.general ? 'General' : project.name}
                {taskLabel(task) && ` · ${taskLabel(task)}`}
              </span>
              <span className="task-card-title clamp-2">{task.title}</span>
            </a>
            <p className="muted">
              The agent gets the task’s description{task.comments ? ' and comments' : ''} with your message
              {task.source === 'github' ? ', and closes the issue with “Fixes” when it commits the work.' : '.'}
            </p>
          </div>
        )}
        {project && !taskRef && (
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
                ? `Ask anything, or check on something on your ${machine}. The agent starts in your home folder.`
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
          account={project.account}
          onSend={async (text) => {
            const run = await api<Run>('/runs', { body: { projectId, prompt: text, voice: true, task: taskRef, machine: runsOn } });
            // The call carries on in the new chat.
            carryCall(run.chat_id);
            window.location.replace(`#/c/${run.chat_id}`);
          }}
          onEnd={() => setCalling(false)}
        />
      )}
      <div className="dock">
        {project && (!taskRef || task) && !calling && (
          <Composer
            key={draftKey}
            onCall={() => setCalling(true)}
            draftKey={draftKey}
            profile={project.profile}
            model={project.model}
            account={project.account}
            placeholder={project.general ? 'Ask anything' : 'Describe the task'}
            autoFocus
            suggestions={taskRef ? undefined : project.general ? SUGGESTIONS.general : SUGGESTIONS.project}
            machine={runsOn}
            onMachine={setPicked}
            onSend={async ({ prompt, images, profile, model, effort }) => {
              const run = await api<Run>('/runs', { body: { projectId, prompt, images, profile, model, effort, task: taskRef, machine: runsOn } });
              // Replace, so Back from the chat returns to the project rather than this empty screen.
              window.location.replace(`#/c/${run.chat_id}`);
            }}
          />
        )}
      </div>
    </div>
  );
}
