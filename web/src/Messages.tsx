import { ArrowDownLeft, ArrowUpRight, AtSign, MessagesSquare, Pause, Play } from 'lucide-react';
import { createContext, useContext, useState } from 'react';
import { api, refreshAll, usePolled } from './api';
import { Chevron, Empty, Group, Markdown, PageTitle, Skeleton } from './components';
import { Crumb, TopBar } from './shell';
import type { AgentMessage, AgentMessageStatus, AgentThread, ChatEvent, ChatMessaging, ChatRef } from './types';
import { timeAgo } from './util';

// Messages between chats' agents (server/src/messaging.ts): how they show in a chat, the chat's
// address and switches, the banner when two chats have used up their turns, and the
// conversations page that follows one back-and-forth in one place.

/** A message to or from another chat's agent, as a chat's events tell it. */
export interface AgentNote {
  id: string;
  direction: 'in' | 'out';
  peerChat: string;
  peerAddress: string;
  body: string;
  replyTo: string | null;
  at: number;
}

/** What became of each message this chat sent, by id, from its status events. */
export const AgentStatus = createContext<ReadonlyMap<string, { status: AgentMessageStatus; error?: string }>>(new Map());

export function agentStatuses(events: ChatEvent[]): Map<string, { status: AgentMessageStatus; error?: string }> {
  const map = new Map<string, { status: AgentMessageStatus; error?: string }>();
  for (const e of events) {
    if (e.type === 'agent_message_status') map.set(e.data.id, { status: e.data.status, error: e.data.error });
  }
  return map;
}

export const SEND_TOOL = 'mcp__control-centre__send_message';

const STATUS_WORD: Record<AgentMessageStatus, string> = { queued: 'Waiting', delivered: 'Delivered', failed: 'Failed' };

export function money(usd: number): string {
  return usd >= 1 ? `$${usd.toFixed(2)}` : usd > 0 ? `$${usd.toFixed(usd < 0.1 ? 3 : 2)}` : '$0';
}

function tokenCount(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M tokens` : n >= 1000 ? `${Math.round(n / 1000)}k tokens` : `${n} tokens`;
}

/**
 * A message between agents: full width, a cyan rule down its side, the other chat named on top
 * (linking to it) with an arrow for which way it went. Unlike your bubbles, which sit on the right.
 */
export function AgentBubble({ note, startedTurn = false }: { note: AgentNote; startedTurn?: boolean }) {
  const statuses = useContext(AgentStatus);
  const out = note.direction === 'out';
  const state = out ? (statuses.get(note.id) ?? { status: 'queued' as const }) : null;
  return (
    <article className={`agent-msg ${out ? 'is-out' : 'is-in'}`} aria-label={out ? `Message to ${note.peerAddress}` : `Message from ${note.peerAddress}`}>
      <header className="agent-msg-head">
        {out ? <ArrowUpRight size={15} strokeWidth={2.4} aria-hidden /> : <ArrowDownLeft size={15} strokeWidth={2.4} aria-hidden />}
        <span className="agent-msg-dir">{out ? 'To' : 'From'}</span>
        <a href={`#/c/${note.peerChat}`} className="agent-msg-peer">
          {note.peerAddress}
        </a>
        {state && <span className={`agent-msg-state is-${state.status}`}>{STATUS_WORD[state.status]}</span>}
        {!out && startedTurn && <span className="agent-msg-state">Started this turn</span>}
      </header>
      <div className="agent-msg-body">
        <Markdown text={note.body} />
      </div>
      {state?.status === 'failed' && state.error && <p className="agent-msg-error">{state.error}</p>}
      {note.replyTo && <p className="agent-msg-foot">Reply to {note.replyTo}</p>}
    </article>
  );
}

/** A switch: a button that's on or off. */
export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch ${on ? 'on' : ''}`} disabled={disabled} onClick={() => onChange(!on)}>
      <span className="switch-knob" />
    </button>
  );
}

/** The chat's address for other agents and which chats it takes messages from: in the chat's menu. */
export function MessagingSettings({ chatId, onDone }: { chatId: string; onDone: () => void }) {
  const { data, error: loadError } = usePolled<{ messaging: ChatMessaging }>(`/chats/${chatId}`, 0);
  const [info, setInfo] = useState<ChatMessaging | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = info ?? data?.messaging ?? null;

  async function save(change: Partial<Pick<ChatMessaging, 'address' | 'acceptProject' | 'acceptOther'>>) {
    setBusy(true);
    setError(null);
    try {
      setInfo(await api<ChatMessaging>(`/chats/${chatId}/messaging`, { method: 'PATCH', body: change }));
      refreshAll();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!current) return loadError ? <p className="error-text">{loadError}</p> : <Skeleton rows={2} />;
  const value = address ?? current.address;
  return (
    <form
      className="msg-settings"
      onSubmit={async (e) => {
        e.preventDefault();
        if (value.trim() === current.address) return onDone();
        if (await save({ address: value })) onDone();
      }}
    >
      <label className="chat-menu-label" htmlFor="chat-address">
        Address for other agents
      </label>
      <input
        id="chat-address"
        className="mono-input"
        value={value}
        onChange={(e) => setAddress(e.target.value)}
        maxLength={90}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="done"
      />
      <p className="chat-menu-hint">Agents in other chats send to this. Project, a slash, then a name.</p>
      <div className="msg-switch-row">
        <span>
          Messages from this project’s chats
        </span>
        <Switch on={current.acceptProject} disabled={busy} label="Take messages from this project’s chats" onChange={(on) => void save({ acceptProject: on })} />
      </div>
      <div className="msg-switch-row">
        <span>
          Messages from other projects
        </span>
        <Switch on={current.acceptOther} disabled={busy} label="Take messages from other projects’ chats" onChange={(on) => void save({ acceptOther: on })} />
      </div>
      <p className="chat-menu-hint">Chats this one has written to can always answer it.</p>
      {error && <p className="error-text">{error}</p>}
      <div className="chat-menu-actions">
        <a href="#/messages" className="btn btn-small" onClick={onDone}>
          Conversations
        </a>
        <button type="submit" className="btn btn-small btn-primary" disabled={busy}>
          Done
        </button>
      </div>
    </form>
  );
}

/** Two chats used up their turns without you: they wait, and Resume gives them a fresh budget. */
export function PausedBanner({ chatId, messaging, onResumed }: { chatId: string; messaging: ChatMessaging; onResumed: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function resume(peer: ChatRef) {
    setBusy(peer.chatId);
    setError(null);
    try {
      await api(`/messaging/${chatId}/${peer.chatId}/resume`, { method: 'POST' });
      onResumed();
      refreshAll();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <>
      {messaging.paused.map((peer) => (
        <div key={peer.chatId} className="msg-paused" role="status">
          <Pause size={17} strokeWidth={2.4} aria-hidden />
          <p>
            <strong>Paused, waiting for you.</strong> This chat and <a href={`#/c/${peer.chatId}`}>{peer.address}</a> have taken their turns. Write in
            either, or resume.
          </p>
          <button type="button" className="btn btn-small" disabled={busy === peer.chatId} onClick={() => resume(peer)}>
            <Play size={14} aria-hidden /> Resume
          </button>
        </div>
      ))}
      {messaging.globalPaused && messaging.queued > 0 && (
        <p className="msg-paused">
          <Pause size={17} strokeWidth={2.4} aria-hidden />
          <span>
            Agent messaging is paused. {messaging.queued === 1 ? 'A message waits' : `${messaging.queued} messages wait`} for this chat.{' '}
            <a href="#/messages">Conversations</a>
          </span>
        </p>
      )}
      {error && <p className="error-text">{error}</p>}
    </>
  );
}

/** The chat's address under its title, with what other agents' turns here have cost; opens its settings. */
export function AddressChip({ messaging, onOpen }: { messaging: ChatMessaging; onOpen: (e: React.MouseEvent<HTMLButtonElement>) => void }) {
  return (
    <button type="button" className="address-chip" onClick={onOpen} title="Address and messages from other chats">
      <AtSign size={14} strokeWidth={2.4} aria-hidden />
      <span className="one-line">{messaging.address}</span>
      {messaging.agentTurns > 0 && (
        <span className="address-cost">
          {messaging.agentTurns} agent {messaging.agentTurns === 1 ? 'turn' : 'turns'} · {money(messaging.costUsd)}
        </span>
      )}
    </button>
  );
}

/** How many pairs of chats are waiting for you: for the sidebar. */
export function useMessagingCount(): number {
  const { data } = usePolled<{ threads: AgentThread[] }>('/messaging', 15000);
  return data?.threads.filter((t) => t.paused).length ?? 0;
}

// --- The conversations page ----------------------------------------------------------------

const pairHref = (t: { a: ChatRef; b: ChatRef }) => `#/messages/${t.a.chatId}/${t.b.chatId}`;

/** Every back-and-forth between chats, latest first, with the switch that pauses them all. */
export function MessagesPage() {
  const { data, error, reload } = usePolled<{ paused: boolean; threads: AgentThread[] }>('/messaging', 5000);
  const [project, setProject] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const threads = data?.threads ?? [];
  const projects = [...new Set(threads.flatMap((t) => [t.a.project, t.b.project]).filter(Boolean))].sort();
  const shown = project ? threads.filter((t) => t.a.project === project || t.b.project === project) : threads;
  const cost = shown.reduce((n, t) => n + t.costUsd, 0);
  const turns = shown.reduce((n, t) => n + t.turns, 0);

  async function setPaused(paused: boolean) {
    setBusy(true);
    try {
      await api('/messaging', { body: { paused } });
      await reload();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page messages-page">
      <TopBar back={{ href: '#/', label: 'Overview' }} title="Messages" />
      <PageTitle
        title="Messages"
        meta={data ? (threads.length ? `${shown.length} ${shown.length === 1 ? 'conversation' : 'conversations'} · ${turns} agent turns · ${money(cost)}` : 'Between chats’ agents') : ' '}
      />

      {data && (
        <Group>
          <div className="cell msg-switch-cell">
            <div className="cell-body">
              <p className="cell-title">Agent messaging</p>
              <p className="cell-meta">{data.paused ? 'Paused: messages wait until you turn it back on.' : 'Agents can message other chats and start turns there.'}</p>
            </div>
            <Switch on={!data.paused} disabled={busy} label="Agent messaging" onChange={(on) => void setPaused(!on)} />
          </div>
        </Group>
      )}

      {projects.length > 1 && (
        <div className="task-chips msg-chips" role="toolbar" aria-label="Filter by project">
          <button type="button" className={`chip ${project ? '' : 'on'}`} onClick={() => setProject(null)}>
            All
          </button>
          {projects.map((p) => (
            <button type="button" key={p} className={`chip ${p === project ? 'on' : ''}`} onClick={() => setProject(p)}>
              {p}
            </button>
          ))}
        </div>
      )}

      {error && <p className="error-text">{error}</p>}
      {!data && !error && <Skeleton rows={3} />}
      {data &&
        (shown.length ? (
          <Group>
            {shown.map((t) => (
              <a key={`${t.a.chatId}/${t.b.chatId}`} href={pairHref(t)} className="cell msg-thread">
                <div className="cell-body">
                  <div className="cell-line">
                    <p className="msg-pair">
                      {t.a.address} <span aria-label="and">⇄</span> {t.b.address}
                    </p>
                    <span className="cell-time">{timeAgo(t.lastAt)}</span>
                  </div>
                  {t.last && (
                    <p className="msg-last clamp-2">
                      <span className="msg-last-from">{t.last.from}:</span> {t.last.body}
                    </p>
                  )}
                  <p className="cell-meta">
                    {t.count} {t.count === 1 ? 'message' : 'messages'}
                    {t.turns > 0 && ` · ${t.turns} agent ${t.turns === 1 ? 'turn' : 'turns'} · ${money(t.costUsd)}`}
                    {t.queued > 0 && ` · ${t.queued} waiting`}
                  </p>
                  {t.paused && <p className="msg-flag">Paused, waiting for you</p>}
                </div>
                <span className="cell-trail">
                  <Chevron />
                </span>
              </a>
            ))}
          </Group>
        ) : (
          <Group>
            <Empty icon={<MessagesSquare size={26} />} title="No messages yet">
              <p>Ask an agent to message another chat by its address, like “ask alpha/near-bridge which port it uses”. Their exchange shows here and in both chats.</p>
            </Empty>
          </Group>
        ))}
    </div>
  );
}

/** One back-and-forth between two chats, oldest first, with what the turns it started cost. */
export function ThreadPage({ a, b }: { a: string; b: string }) {
  const { data, error, reload } = usePolled<{ a: ChatRef; b: ChatRef; messages: AgentMessage[]; paused: boolean }>(`/messaging/${a}/${b}`, 4000);
  const [busy, setBusy] = useState(false);
  const back = { href: '#/messages', label: 'Messages' };
  const cost = data?.messages.reduce((n, m) => n + (m.costUsd ?? 0), 0) ?? 0;
  const tokens = data?.messages.reduce((n, m) => n + (m.tokens ?? 0), 0) ?? 0;
  const turns = data?.messages.filter((m) => m.startedTurn).length ?? 0;

  async function resume() {
    setBusy(true);
    try {
      await api(`/messaging/${a}/${b}/resume`, { method: 'POST' });
      await reload();
    } finally {
      setBusy(false);
    }
  }

  const chatLink = (c: ChatRef) =>
    c.deleted ? (
      <span className="msg-chat-link is-gone">{c.address} (deleted)</span>
    ) : (
      <a href={`#/c/${c.chatId}`} className="msg-chat-link">
        <span className="msg-chat-address">{c.address}</span>
        <span className="msg-chat-title one-line">
          {c.project} · {c.title}
        </span>
      </a>
    );

  return (
    <div className="page messages-page">
      <TopBar back={back} title="Conversation" />
      <Crumb {...back} />
      {error && <p className="error-text">{error}</p>}
      {!data && !error && <Skeleton rows={4} />}
      {data && (
        <>
          <div className="msg-thread-head">
            {chatLink(data.a)}
            {chatLink(data.b)}
          </div>
          <p className="page-meta">
            {data.messages.length} {data.messages.length === 1 ? 'message' : 'messages'}
            {turns > 0 && ` · ${turns} agent ${turns === 1 ? 'turn' : 'turns'} · ${money(cost)} · ${tokenCount(tokens)}`}
          </p>
          {data.paused && (
            <div className="msg-paused" role="status">
              <Pause size={17} strokeWidth={2.4} aria-hidden />
              <p>
                <strong>Paused, waiting for you.</strong> These chats have taken their turns. Write in either, or resume.
              </p>
              <button type="button" className="btn btn-small" disabled={busy} onClick={resume}>
                <Play size={14} aria-hidden /> Resume
              </button>
            </div>
          )}
          <div className="msg-list">
            {data.messages.map((m) => {
              const fromA = m.fromChat === data.a.chatId;
              return (
                <article key={m.id} className={`agent-msg ${fromA ? 'is-a' : 'is-b'}`}>
                  <header className="agent-msg-head">
                    <ArrowUpRight size={15} strokeWidth={2.4} aria-hidden />
                    <a href={`#/c/${m.fromChat}`} className="agent-msg-peer">
                      {m.fromAddress}
                    </a>
                    <span className="agent-msg-dir">to</span>
                    <a href={`#/c/${m.toChat}`} className="agent-msg-peer is-quiet">
                      {m.toAddress}
                    </a>
                  </header>
                  <div className="agent-msg-body">
                    <Markdown text={m.body} />
                  </div>
                  {m.status === 'failed' && m.error && <p className="agent-msg-error">{m.error}</p>}
                  <p className="agent-msg-foot">
                    <span className={`agent-msg-state is-${m.status}`}>{STATUS_WORD[m.status]}</span>
                    <span>{timeAgo(m.createdAt)}</span>
                    {m.startedTurn && <span>Started a turn{m.costUsd ? ` · ${money(m.costUsd)}` : ''}</span>}
                    {m.replyTo && <span>Reply to {m.replyTo}</span>}
                    <span className="agent-msg-id">{m.id}</span>
                  </p>
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
