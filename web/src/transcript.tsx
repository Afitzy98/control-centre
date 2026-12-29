import { Check, ChevronRight, CircleCheck, FileText, FoldVertical, PenLine, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { api } from './api';
import { fileName, onlyAttachments, uploadUrl } from './attachments';
import { Markdown, Spinner } from './components';
import { openLightbox } from './Lightbox';
import { AgentBubble, SEND_TOOL, type AgentNote } from './Messages';
import { EFFORT_LABEL, modelName, useModels, type Effort } from './models';
import type { RunEvent } from './types';
import { describeTool, duration, shortPath } from './util';

// How a run's events read as a conversation: text, grouped tool calls, approvals and the result.

export interface ToolItem {
  key: string;
  id: string;
  name: string;
  input: any;
  output?: string;
  isError?: boolean;
  decision?: string;
  approvalId?: string;
  /** What you answered, when the agent asked you questions. */
  answers?: Record<string, string>;
}

export type Block =
  | { key: string; kind: 'init'; model?: string }
  | { key: string; kind: 'text'; text: string }
  | { key: string; kind: 'tools'; tools: ToolItem[] }
  | { key: string; kind: 'result'; data: any }
  | { key: string; kind: 'error'; message: string }
  | { key: string; kind: 'user'; message: UserMessage }
  | { key: string; kind: 'compact'; compact: Compaction }
  | { key: string; kind: 'flagged'; message: string }
  | { key: string; kind: 'agent'; note: AgentNote }
  /** Getting a run going on another machine: connecting, copying Claude Code, bringing the conversation over. */
  | { key: string; kind: 'machine'; text: string };

/** The conversation being summarised to free up context: after a long turn, when you asked, or at Claude Code's limit. */
export interface Compaction {
  trigger: 'auto' | 'manual' | 'limit';
  state: 'running' | 'done' | 'failed';
  preTokens?: number;
  postTokens?: number;
  error?: string;
}

/** A message sent while the agent worked, as its events tell it. */
export interface UserMessage {
  eventId: number;
  text: string;
  /** Attached images: upload ids. */
  images?: string[];
  /** queued: waiting for a turn boundary; delivered: the agent has it; moved: it started the next run instead. */
  state: 'queued' | 'delivered' | 'cancelled' | 'moved';
}

export interface Approval {
  approvalId: string;
  toolName: string;
  input: any;
}

/** Claude Code's error when Claude's safeguards flag a session: every later resume of it fails too. */
const isFlagged = (text?: string | null) => !!text && text.startsWith('API Error:') && text.includes('safeguards flagged this session');

export function buildTranscript(events: RunEvent[]) {
  const blocks: Block[] = [];
  const tools = new Map<string, ToolItem>();
  // Sends to other chats show as their message instead, unless the send failed.
  const sends = new Set<string>();
  const byApproval = new Map<string, ToolItem>();
  const approvals = new Map<string, Approval>();
  const resolved = new Set<string>();
  let lastTool: ToolItem | undefined;
  const messages = new Map<number, UserMessage>();
  let model: string | undefined;
  let effort: string | undefined;

  for (const e of events) {
    const d = e.data;
    switch (e.type) {
      case 'prompt':
        effort = d.effort ?? undefined;
        break;
      case 'init':
        model = d.model;
        blocks.push({ key: `i${e.seq}`, kind: 'init', model: d.model });
        break;
      case 'text':
        if (!isFlagged(d.text)) blocks.push({ key: `t${e.seq}`, kind: 'text', text: d.text });
        break;
      case 'tool_use': {
        const item: ToolItem = { key: `u${e.seq}`, id: d.id, name: d.name, input: d.input };
        tools.set(d.id, item);
        lastTool = item;
        if (d.name === SEND_TOOL) {
          sends.add(d.id);
          break;
        }
        const prev = blocks[blocks.length - 1];
        if (prev?.kind === 'tools') prev.tools.push(item);
        else blocks.push({ key: `g${e.seq}`, kind: 'tools', tools: [item] });
        break;
      }
      case 'tool_result': {
        const item = tools.get(d.toolUseId);
        if (item) {
          item.output = d.output;
          item.isError = d.isError;
          if (sends.has(d.toolUseId) && d.isError) blocks.push({ key: `g${e.seq}`, kind: 'tools', tools: [item] });
        }
        break;
      }
      case 'agent_message':
        blocks.push({
          key: `a${e.seq}`,
          kind: 'agent',
          note: { id: d.id, direction: d.direction, peerChat: d.peerChat, peerAddress: d.peerAddress, body: d.body, replyTo: d.replyTo ?? null, at: e.at },
        });
        break;
      case 'approval':
        approvals.set(d.approvalId, { approvalId: d.approvalId, toolName: d.toolName, input: d.input });
        if (lastTool && lastTool.name === d.toolName && lastTool.output === undefined) {
          lastTool.approvalId = d.approvalId;
          byApproval.set(d.approvalId, lastTool);
        }
        break;
      case 'user_message': {
        const message: UserMessage = { eventId: e.id, text: d.text, images: d.images, state: 'queued' };
        messages.set(e.id, message);
        blocks.push({ key: `m${e.seq}`, kind: 'user', message });
        break;
      }
      case 'user_message_delivered':
      case 'user_message_cancelled':
      case 'user_message_moved': {
        const message = messages.get(d.eventId);
        if (message) message.state = e.type === 'user_message_delivered' ? 'delivered' : e.type === 'user_message_cancelled' ? 'cancelled' : 'moved';
        break;
      }
      case 'approval_resolved': {
        resolved.add(d.approvalId);
        const item = byApproval.get(d.approvalId);
        if (item) {
          item.decision = d.decision;
          item.answers = d.answers;
        }
        break;
      }
      case 'result': {
        if (d.isError && isFlagged(d.result)) {
          blocks.push({ key: `f${e.seq}`, kind: 'flagged', message: d.result });
          break;
        }
        const lastText = [...blocks].reverse().find((b) => b.kind === 'text') as { text: string } | undefined;
        const showText = !d.isError && d.result && d.result.trim() !== lastText?.text.trim();
        blocks.push({ key: `r${e.seq}`, kind: 'result', data: {
            ...d,
            showText,
            model,
            effort,
          },
        });
        break;
      }
      case 'error':
        // Claude Code exits with an error after a flag: the flag is the news.
        if (!blocks.some((b) => b.kind === 'flagged')) blocks.push({ key: `e${e.seq}`, kind: 'error', message: d.message });
        break;
      case 'machine_status':
        blocks.push({ key: `s${e.seq}`, kind: 'machine', text: d.text });
        break;
      case 'compacting':
        blocks.push({ key: `c${e.seq}`, kind: 'compact', compact: { trigger: d.trigger, state: 'running' } });
        break;
      case 'compacted': {
        const open = [...blocks].reverse().find((b) => b.kind === 'compact' && b.compact.state === 'running') as Extract<Block, { kind: 'compact' }> | undefined;
        const compact: Compaction = { trigger: d.trigger, state: d.error ? 'failed' : 'done', preTokens: d.preTokens, postTokens: d.postTokens, error: d.error };
        if (open) open.compact = compact;
        else blocks.push({ key: `c${e.seq}`, kind: 'compact', compact });
        break;
      }
    }
  }

  const pendingApprovals = [...approvals.values()].filter((a) => !resolved.has(a.approvalId));
  return { blocks, pendingApprovals };
}

const DECISION_LABEL: Record<string, string> = {
  allow: 'You allowed this',
  allow_session: 'You allowed this for the run',
  deny: 'You denied this',
  answer: 'You answered',
};

/** `live`: the run is still going, so an unanswered step is in progress rather than cut off. */
export function BlockView({ block, base, live = false, chatId, onRephrase }: { block: Block; base?: string; live?: boolean; chatId?: string; onRephrase?: () => void }) {
  const models = useModels();
  switch (block.kind) {
    case 'user':
      return <SentMessage message={block.message} live={live} chatId={chatId} />;
    case 'init':
      return null;
    case 'agent':
      return <AgentBubble note={block.note} />;
    case 'text':
      return <Markdown text={block.text} />;
    case 'tools':
      return <Activity tools={block.tools} base={base} live={live} />;
    case 'result': {
      const d = block.data;
      const ran = d.model ? `${modelName(d.model, models)}${d.effort ? `, ${(EFFORT_LABEL[d.effort as Effort] ?? d.effort).toLowerCase()} effort` : ''}` : '';
      const stats = [ran, duration(d.durationMs), d.numTurns ? `${d.numTurns} turns` : ''].filter(Boolean);
      if (d.isError) {
        return (
          <div className="callout bad">
            <p className="callout-title">The run failed</p>
            <p className="prewrap">{d.error ?? 'Something went wrong.'}</p>
          </div>
        );
      }
      return (
        <>
          {d.showText && <Markdown text={d.result} />}
          <p className="result-line">
            <CircleCheck size={15} aria-hidden />
            <span>Finished</span>
            {stats.map((s) => (
              <span key={s}>{s}</span>
            ))}
          </p>
        </>
      );
    }
    case 'error':
      return (
        <div className="callout bad">
          <p className="callout-title">Error</p>
          <p className="prewrap">{block.message}</p>
        </div>
      );
    case 'compact':
      return <CompactLine compact={block.compact} live={live} />;
    case 'machine':
      return <p className="turn-note machine-status">{block.text}</p>;
    case 'flagged':
      return (
        <div className="callout bad">
          <p className="callout-title">Claude’s safeguards flagged this session</p>
          {onRephrase && (
            <>
              <p>It can’t carry on with this model. Your next message starts a new session in this chat, and the agent won’t remember what’s above, so include what it needs to know. Choosing another model carries on this session instead.</p>
              <button type="button" className="btn btn-small flagged-rephrase" onClick={onRephrase}>
                <PenLine size={15} aria-hidden /> Rephrase
              </button>
            </>
          )}
          <details className="flagged-details">
            <summary>What Claude Code said</summary>
            <p className="prewrap">{block.message}</p>
          </details>
        </div>
      );
  }
}

const COMPACT_LABEL = {
  auto: 'Compacted the conversation, as it was getting long',
  manual: 'Compacted the conversation',
  limit: 'Compacted the conversation: the context was full',
};

/** Thousands of tokens, as Claude Code writes them: 38k, 1.2M. */
export function tokens(n: number): string {
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(n >= 9_950_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** A rule across the chat where the conversation was compacted. While it runs, the live line says so instead. */
function CompactLine({ compact, live }: { compact: Compaction; live: boolean }) {
  if (compact.state === 'running' && live) return null;
  if (compact.state === 'failed') {
    return (
      <div className="callout bad">
        <p className="callout-title">Couldn’t compact the conversation</p>
        <p className="prewrap">{compact.error}</p>
      </div>
    );
  }
  const saved = compact.preTokens && compact.postTokens ? `${tokens(compact.preTokens)} to ${tokens(compact.postTokens)} tokens` : '';
  return (
    <p className={`compact-line ${compact.state === 'running' ? 'cut' : ''}`}>
      <FoldVertical size={14} aria-hidden />
      <span>{compact.state === 'running' ? 'Compacting stopped before it finished' : COMPACT_LABEL[compact.trigger] ?? COMPACT_LABEL.manual}</span>
      {saved && <span className="compact-saved">{saved}</span>}
    </p>
  );
}

/**
 * A message sent mid-run, where it was sent. Queued ones can be cancelled until the agent's next
 * turn boundary; one that moved to the next run shows there as that run's prompt instead.
 */
/**
 * What you attached, on the right above the words: files as chips that download on a tap, then
 * images, each opening full size to zoom.
 */
export function SentAttachments({ ids }: { ids: string[] }) {
  const files = ids.filter((id) => fileName(id) !== null);
  const images = ids.filter((id) => fileName(id) === null);
  return (
    <>
      {files.length > 0 && (
        <div className="sent-files">
          {files.map((id) => (
            <a key={id} href={uploadUrl(id)} download={fileName(id)!} className="sent-file" title={`Download ${fileName(id)}`}>
              <FileText size={16} strokeWidth={2.2} aria-hidden />
              <span>{fileName(id)}</span>
            </a>
          ))}
        </div>
      )}
      {images.length > 0 && <SentImages ids={images} />}
    </>
  );
}

function SentImages({ ids }: { ids: string[] }) {
  return (
    <div className="sent-images">
      {ids.map((id) => (
        <a
          key={id}
          href={uploadUrl(id)}
          target="_blank"
          rel="noreferrer"
          className="sent-image"
          onClick={(e) => {
            e.preventDefault();
            openLightbox({ kind: 'image', src: uploadUrl(id), alt: 'Attached image' });
          }}
        >
          <img
            src={uploadUrl(id)}
            alt="Attached image"
            loading="lazy"
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalHeight) img.style.setProperty('--ar', String(img.naturalWidth / img.naturalHeight));
            }}
          />
        </a>
      ))}
    </div>
  );
}

function SentMessage({ message, live, chatId }: { message: UserMessage; live: boolean; chatId?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (message.state === 'cancelled' || message.state === 'moved') return null;
  // Still queued in a run that has ended without passing it on: a restart cut it off.
  const lost = message.state === 'queued' && !live;
  const queued = message.state === 'queued' && live;

  async function cancel() {
    setBusy(true);
    setError(null);
    try {
      await api(`/chats/${chatId}/messages/${message.eventId}`, { method: 'DELETE' });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className={`sent ${queued ? 'queued' : ''} ${lost ? 'lost' : ''}`}>
      {message.images?.length ? <SentAttachments ids={message.images} /> : null}
      {!(message.images?.length && onlyAttachments(message.text, message.images)) && <p className="bubble">{message.text}</p>}
      {(queued || lost) && (
        <p className="sent-note">
          {queued ? (
            <>
              <span className="sent-state">Queued</span>
              <span className="sent-hint">Sends after this step</span>
              {chatId && (
                <button type="button" className="sent-cancel" onClick={cancel} disabled={busy}>
                  {busy ? 'Cancelling…' : 'Cancel'}
                </button>
              )}
            </>
          ) : (
            <span className="sent-state">Not delivered: the run ended first. Send it again.</span>
          )}
        </p>
      )}
      {error && <p className="error-text sent-error">{error}</p>}
    </div>
  );
}

const COLLAPSE_AFTER = 4;

export function Activity({ tools, base, live }: { tools: ToolItem[]; base?: string; live: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const hidden = tools.length > COLLAPSE_AFTER + 1 && !expanded ? tools.length - COLLAPSE_AFTER : 0;
  // When collapsed, keep the latest calls visible: that's what you want while it works.
  const shown = hidden ? tools.slice(-COLLAPSE_AFTER) : tools;
  return (
    <ol className="steps">
      {hidden > 0 && (
        <li>
          <button className="step-more" onClick={() => setExpanded(true)}>
            <span className="step-mark">
              <Plus size={14} strokeWidth={2.6} />
            </span>
            {hidden} earlier {hidden === 1 ? 'step' : 'steps'}
          </button>
        </li>
      )}
      {shown.map((t) => (
        <ToolRow key={t.key} tool={t} base={base} live={live} />
      ))}
    </ol>
  );
}

/** A step in plain words: the tool's own description when it gave one, else what it did and to what. */
function stepLabel(tool: ToolItem, base?: string) {
  if (tool.name === 'AskUserQuestion') {
    const questions: Question[] = tool.input?.questions ?? [];
    return <span className="step-text">{questions.length === 1 ? `Asked you: ${questions[0].question}` : `Asked you ${questions.length} questions`}</span>;
  }
  const own = tool.input?.description;
  if (typeof own === 'string' && own.trim() && tool.name !== 'TodoWrite') return <span className="step-text">{own}</span>;
  const { verb, target } = describeTool(tool.name, tool.input, base);
  return (
    <span className="step-text">
      {verb} {target && <code>{target}</code>}
    </span>
  );
}

export function ToolRow({ tool, base, live }: { tool: ToolItem; base?: string; live: boolean }) {
  const denied = tool.decision === 'deny';
  const waiting = tool.output === undefined && !!tool.approvalId && !tool.decision;
  const state = denied || tool.isError ? 'failed' : tool.output !== undefined ? 'done' : waiting ? 'waiting' : live ? 'now' : 'cut';
  const mark = {
    done: <Check size={14} strokeWidth={3} />,
    failed: <X size={14} strokeWidth={3} />,
    now: <Spinner size={15} />,
    waiting: <span className="step-dot" />,
    cut: <span className="step-ring" />,
  }[state];
  return (
    <li>
      <details className={`step ${state}`}>
        <summary>
          <span className="step-mark" aria-label={state === 'waiting' ? 'Waiting for you' : undefined}>
            {mark}
          </span>
          {stepLabel(tool, base)}
          <ChevronRight size={15} className="step-chev" aria-hidden />
        </summary>
        <div className="step-detail">
          {tool.name === 'AskUserQuestion' ? (
            <QuestionsAsked input={tool.input} answers={tool.answers} />
          ) : (
            <ToolDetail name={tool.name} input={tool.input} base={base} captions={false} />
          )}
          {tool.decision && !tool.answers && <p className="muted small">{DECISION_LABEL[tool.decision]}</p>}
          {tool.output !== undefined && !tool.answers && <pre className={`out ${tool.isError ? 'failed' : ''}`}>{tool.output || '(no output)'}</pre>}
        </div>
      </details>
    </li>
  );
}

/**
 * The part of a tool call you need to judge it: the command, the diff, the file. Without
 * captions when the step's own line already says what and where.
 */
export function ToolDetail({ name, input, base, captions = true }: { name: string; input: any; base?: string; captions?: boolean }) {
  if (!input) return null;
  if (name === 'Bash') {
    return (
      <>
        {captions && input.description && <p className="detail-caption">{input.description}</p>}
        <pre className="code">{input.command}</pre>
      </>
    );
  }
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits: { old_string: string; new_string: string }[] = name === 'Edit' ? [input] : input.edits ?? [];
    return (
      <>
        {captions && <p className="detail-caption">{shortPath(input.file_path ?? '', base)}</p>}
        {edits.map((ed, i) => (
          <pre className="code diff" key={i}>
            {(ed.old_string ?? '').split('\n').map((l, j) => (
              <span className="del" key={`o${j}`}>
                {l}
                {'\n'}
              </span>
            ))}
            {(ed.new_string ?? '').split('\n').map((l, j) => (
              <span className="ins" key={`n${j}`}>
                {l}
                {'\n'}
              </span>
            ))}
          </pre>
        ))}
      </>
    );
  }
  if (name === 'Write') {
    return (
      <>
        {captions && <p className="detail-caption">New file {shortPath(input.file_path ?? '', base)}</p>}
        <pre className="code">{input.content}</pre>
      </>
    );
  }
  return <pre className="code">{JSON.stringify(input, null, 2)}</pre>;
}

export function ApprovalSheet({ runId, approval, base, pendingCount }: { runId: string; approval: Approval; base?: string; pendingCount: number }) {
  if (approval.toolName === 'AskUserQuestion') return <QuestionSheet key={approval.approvalId} runId={runId} approval={approval} pendingCount={pendingCount} />;
  return <ToolApprovalSheet runId={runId} approval={approval} base={base} pendingCount={pendingCount} />;
}

function ToolApprovalSheet({ runId, approval, base, pendingCount }: { runId: string; approval: Approval; base?: string; pendingCount: number }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [showNote, setShowNote] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { verb } = describeTool(approval.toolName, approval.input, base);

  async function decide(decision: 'allow' | 'allow_session' | 'deny') {
    setBusy(true);
    setError(null);
    try {
      await api(`/runs/${runId}/approvals/${approval.approvalId}`, {
        body: { decision, message: decision === 'deny' ? note : undefined },
      });
      setShowNote(false);
      setNote('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="approval" aria-label="Approval needed">
      <div className="approval-head">
        <p className="approval-title">
          {approval.toolName === 'Bash' ? 'Run this command?' : `Allow ${approval.toolName}?`}
        </p>
        {pendingCount > 1 && <span className="approval-count">{pendingCount} waiting</span>}
      </div>
      <div className="approval-body">
        {approval.toolName !== 'Bash' && <p className="detail-caption">{verb}</p>}
        <ToolDetail name={approval.toolName} input={approval.input} base={base} />
      </div>
      {showNote ? (
        <textarea
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Tell the agent what to do instead"
          autoFocus
        />
      ) : (
        <button type="button" className="approval-link" onClick={() => setShowNote(true)}>
          Deny with a note
        </button>
      )}
      {error && <p className="error-text">{error}</p>}
      <div className="approval-actions">
        <button className="btn ap-deny" disabled={busy} onClick={() => decide('deny')}>
          Deny
        </button>
        <button className="btn ap-session" disabled={busy} onClick={() => decide('allow_session')}>
          Allow for run
        </button>
        <button className="btn ap-allow" disabled={busy} onClick={() => decide('allow')}>
          Allow
        </button>
      </div>
    </section>
  );
}

/** One of the agent's questions (AskUserQuestion), with its 2 to 4 options. */
interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string; preview?: string }[];
}

/** The questions the agent asked, and what you answered, as a step shows them afterwards. */
function QuestionsAsked({ input, answers }: { input: any; answers?: Record<string, string> }) {
  const questions: Question[] = input?.questions ?? [];
  return (
    <dl className="asked">
      {questions.map((q, i) => (
        <div key={i}>
          <dt>{q.question}</dt>
          <dd>{answers?.[q.question] ?? q.options.map((o) => o.label).join(' · ')}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The agent's questions, to answer by tapping an option (or several, where it allows) or typing
 * your own. The answers go back as the tool's input, which is how Claude Code reads them.
 */
function QuestionSheet({ runId, approval, pendingCount }: { runId: string; approval: Approval; pendingCount: number }) {
  const questions: Question[] = approval.input?.questions ?? [];
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [own, setOwn] = useState<(string | null)[]>(() => questions.map(() => null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answerTo = (i: number) => [...picked[i], own[i]?.trim() ?? ''].filter(Boolean).join(', ');
  const ready = questions.length > 0 && questions.every((_, i) => answerTo(i));

  function pick(i: number, label: string) {
    const multi = questions[i].multiSelect;
    setPicked((p) => p.map((labels, j) => (j !== i ? labels : multi ? (labels.includes(label) ? labels.filter((l) => l !== label) : [...labels, label]) : [label])));
    if (!multi) setOwn((o) => o.map((t, j) => (j === i ? null : t)));
  }

  function toggleOwn(i: number) {
    const multi = questions[i].multiSelect;
    setOwn((o) => o.map((t, j) => (j !== i ? t : t === null ? '' : multi ? null : t)));
    if (!multi) setPicked((p) => p.map((labels, j) => (j === i ? [] : labels)));
  }

  async function send(decision: 'answer' | 'deny') {
    setBusy(true);
    setError(null);
    try {
      const answers = Object.fromEntries(questions.map((q, i) => [q.question, answerTo(i)]));
      await api(`/runs/${runId}/approvals/${approval.approvalId}`, { body: decision === 'answer' ? { decision, answers } : { decision } });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <section className="approval questions" aria-label="The agent has a question">
      <div className="approval-head">
        <p className="approval-title">{questions.length === 1 ? 'A question for you' : `${questions.length} questions for you`}</p>
        {pendingCount > 1 && <span className="approval-count">{pendingCount} waiting</span>}
      </div>
      <div className="approval-body">
        {questions.map((q, i) => {
          const preview = q.options.find((o) => picked[i].includes(o.label) && o.preview)?.preview;
          return (
            <fieldset className="question" key={i}>
              <legend>
                {q.header && <span className="question-tag">{q.header}</span>}
                <span className="question-text">{q.question}</span>
                {q.multiSelect && <span className="question-hint">Pick any that apply</span>}
              </legend>
              {q.options.map((o) => {
                const on = picked[i].includes(o.label);
                return (
                  <button type="button" key={o.label} className={`q-option ${on ? 'on' : ''}`} aria-pressed={on} disabled={busy} onClick={() => pick(i, o.label)}>
                    <span className={`q-mark ${q.multiSelect ? 'multi' : ''}`} aria-hidden>
                      {on && <Check size={13} strokeWidth={3.2} />}
                    </span>
                    <span className="q-label">
                      <span className="q-name">{o.label}</span>
                      {o.description && <span className="q-desc">{o.description}</span>}
                    </span>
                  </button>
                );
              })}
              <button type="button" className={`q-option ${own[i] !== null ? 'on' : ''}`} aria-pressed={own[i] !== null} disabled={busy} onClick={() => toggleOwn(i)}>
                <span className={`q-mark ${q.multiSelect ? 'multi' : ''}`} aria-hidden>
                  {own[i] !== null && <Check size={13} strokeWidth={3.2} />}
                </span>
                <span className="q-label">
                  <span className="q-name">Something else</span>
                </span>
              </button>
              {own[i] !== null && (
                <textarea
                  rows={2}
                  value={own[i] ?? ''}
                  onChange={(e) => setOwn((o) => o.map((t, j) => (j === i ? e.target.value : t)))}
                  placeholder="Your answer"
                  aria-label={`Your answer to: ${q.question}`}
                  autoFocus
                />
              )}
              {preview && <pre className="code">{preview}</pre>}
            </fieldset>
          );
        })}
      </div>
      {error && <p className="error-text">{error}</p>}
      <div className="approval-actions two">
        <button className="btn ap-deny" disabled={busy} onClick={() => send('deny')}>
          Skip
        </button>
        <button className="btn ap-allow" disabled={busy || !ready} onClick={() => send('answer')}>
          {questions.length === 1 ? 'Send answer' : 'Send answers'}
        </button>
      </div>
    </section>
  );
}
