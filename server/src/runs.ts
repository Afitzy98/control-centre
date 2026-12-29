import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import type { EffortLevel, HookCallbackMatcher, McpServerConfig, Options, PermissionResult, PermissionUpdate, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentQuery, StartAgent } from './agent.js';
import { config } from './config.js';
import { db } from './db.js';
import { ValidationError, type Profile, type Project } from './projects.js';
import { supportsAdaptiveThinking } from './models.js';
import { projectBrief } from './brief.js';
import { attachedFile, attachmentsOnly, filesDir, filesNote, imageBlock, plotsDir } from './uploads.js';
import { cliArgs, launch, LOCAL, machineName, moveSession, prepareLaunch, pullPlots, rehome, remoteTail, sendFiles, stopRemote, toRemote, type RemoteLaunch } from './machines.js';
import { recordRateLimit } from './usage.js';
import { ACCOUNTS, accountEnv } from './accounts.js';
import { effectiveAccount, type AccountSwitch } from './switch.js';

export type RunStatus = 'running' | 'waiting' | 'done' | 'error' | 'stopped' | 'interrupted';

export interface Run {
  id: string;
  project_id: string;
  chat_id: string;
  session_id: string | null;
  resumed_from: string | null;
  prompt: string;
  profile: Profile;
  model: string | null;
  /** Reasoning effort asked for; null leaves it to the model's default. */
  effort: EffortLevel | null;
  /** Left from fast mode, which this plan doesn't offer: always 0 now. */
  fast: number;
  status: RunStatus;
  result: string | null;
  error: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  num_turns: number | null;
  created_at: number;
  finished_at: number | null;
  /** When its agent last finished a turn with nothing queued: the run itself may stay open on background work. */
  replied_at: number | null;
  /** The agent message (messaging.ts) it was started to answer. */
  agent_message: string | null;
  /** Tokens it used, as Claude Code counted them with its cost. */
  tokens: number | null;
  /** The machine it ran on (machines.ts): null for this computer. */
  machine: string | null;
}

export interface RunEvent {
  /** The events table rowid: increases across every run, so it orders a whole chat. */
  id: number;
  seq: number;
  type: string;
  data: Record<string, unknown>;
  at: number;
}

export interface ChatEvent extends RunEvent {
  runId: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  status: RunStatus;
  preview: string | null;
  turns: number;
  cost_usd: number | null;
  updated_at: number;
  /** Runs that finished since you last opened the chat. */
  unread: number;
}

/** 'answer' replies to the agent's questions (AskUserQuestion) with the answers given. */
export type ApprovalDecision = 'allow' | 'allow_session' | 'deny' | 'answer';

/** Answers to AskUserQuestion: question text to the chosen label (several joined by ", "), or what was typed. */
export type Answers = Record<string, string>;

/** How full a session's context window is, measured as a turn ends. */
export interface ContextReading {
  tokens: number;
  max: number;
  percent: number;
}

/** Why a chat is being compacted: it was long when the agent finished, you asked, or Claude Code hit its own limit mid-work. */
type CompactTrigger = 'auto' | 'manual' | 'limit';

interface PendingApproval {
  resolve: (decision: { decision: ApprovalDecision; message?: string; answers?: Answers }) => void;
}

/** A message from the agent in another chat, as it's handed to this one. */
export interface InboundMessage {
  id: string;
  /** The sender's address. */
  from: string;
  fromChat: string;
  body: string;
  replyTo: string | null;
}

/** The router for messages between chats' agents (messaging.ts), as the run manager uses it. */
export interface Inbox {
  address(chatId: string): string;
  /** The system prompt's note on messaging, with the chat's address. */
  systemNote(chatId: string): string;
  /** The tools an agent sends and lists with. */
  tools(ctx: { chatId: string; runId: string }): McpServerConfig;
  /** Messages to hand a run now (marked delivered). `startsTurn`: the agent is between turns, so at most one, if the guardrails allow. */
  take(chatId: string, runId: string, startsTurn: boolean): InboundMessage[];
  /** Sends of this chat's that failed since its agent last heard, to tell it. */
  notices(chatId: string): string | null;
  runEnded(run: { chatId: string; runId: string; status: RunStatus; error: string | null; agentMessage: string | null }): void;
  chatDeleted(chatId: string): void;
}

/** How a message from another chat's agent reaches this one: marked as such, never as the user. */
const forAgentMessage = (m: InboundMessage) =>
  `<agent-message from="${m.from}" id="${m.id}"${m.replyTo ? ` reply_to="${m.replyTo}"` : ''}>\n${m.body.replaceAll('</agent-message>', '<\\/agent-message>')}\n</agent-message>`;

/** Options a message sent mid-run carries, used if it ends up starting a follow-up run. */
export interface MessageOptions {
  profile?: Profile;
  model?: string | null;
  effort?: EffortLevel | null;
  /** Said aloud on a voice call: the agent is told to answer as it would on the phone. */
  voice?: boolean;
  /** On a call, what the agent's voice was saying when this message cut it off: it's told so. */
  cutOff?: string;
  /** Images attached to the message: upload ids. */
  images?: string[];
  /** Starts a new session rather than resuming the chat's: after Claude's safeguards flagged it. */
  fresh?: boolean;
  /** The machine to run on (machines.ts); a chat's runs otherwise stay where it last ran. */
  machine?: string;
}

/**
 * Live output that isn't stored: deltas of the block the model is writing now. Sent to listeners
 * with no id, so they never move Last-Event-ID; the complete text arrives as a stored event.
 */
export interface TransientEvent {
  /** background_output: the latest lines of a background command's output, whole each time. */
  type: 'text_delta' | 'thinking' | 'background_output';
  /** Which block: the message id and block index. For background output, the task id. */
  key: string;
  /** Where `text` starts in the block, so a client can drop what it already has. 0 for background output. */
  offset: number;
  text: string;
  runId: string;
  at: number;
}

interface Draft {
  key: string;
  kind: 'text' | 'thinking';
  text: string;
}

/** A message sent while the agent works, held here (so it can still be cancelled) until a turn boundary. */
interface QueuedMessage {
  /** The rowid of its user_message event: how the UI and the API refer to it. */
  eventId: number;
  uuid: string;
  text: string;
  opts: MessageOptions;
}

/**
 * What a message spoken on a call carries to the agent ahead of its words. Only the agent sees
 * it: the stored prompt and the chat show just what was said.
 */
const VOICE_NOTE = [
  '<voice-call>',
  'The user is on a voice call with you from the control centre. They said this aloud, through speech-to-text, so expect',
  'misheard words: go with the likely meaning, and ask only if you really can\'t tell. Your text replies are read aloud',
  'to them. Talk the way a friend who knows the work would on the phone: warm, relaxed, everyday words and contractions,',
  'mostly one to three short sentences. React to what they said the way a person would, then answer. Start with the',
  'answer, not a preamble, and vary how you open rather than starting every reply with "Sure" or "Okay".',
  'No markdown, headings, lists, tables, code or file paths unless',
  'they ask, and no written summary at the end; say what you did in a sentence or two. Round numbers and say them the',
  'way people do. When you need information from them, ask one question at a time and wait for the answer. Before a',
  'long piece of work, say in a sentence what you are about to do. Before you use any tool, first say a few words out',
  'loud, like "Let me check.", so there is no silence while you work. Small talk needs no deep thinking: answer at',
  'once. Think properly when there is real work.',
  '</voice-call>',
].join(' ');

const forAgent = (text: string, voice?: boolean, cutOff?: string) =>
  voice
    ? `${VOICE_NOTE}${cutOff ? `\n\n<cut-off>They talked over you while you were saying: "${cutOff}" They didn't hear the rest of your reply; if it mattered, work it in briefly.</cut-off>` : ''}\n\n${text}`
    : text;

/**
 * A run's prompt stream. The SDK pulls from it for the whole run; it ends when closed, which
 * lets the query finish. Messages are pushed only when they should reach the agent.
 */
class InputStream implements AsyncIterable<SDKUserMessage> {
  private ready: { message: SDKUserMessage; sent?: Promise<void> }[] = [];
  private wake?: () => void;
  closed = false;
  /** On another machine: attached files are copied there first, and the note gives their paths there. */
  remote?: { home: string; send: (files: string[]) => Promise<void> };

  push(uuid: string, text: string, images?: string[]): void {
    // Attached images go first, as Claude reads them best, then where any files are, then the words.
    const blocks = (images ?? []).map(imageBlock).filter((b) => b !== null);
    let files = filesNote(images);
    let sent: Promise<void> | undefined;
    if (files && this.remote) {
      const { home, send } = this.remote;
      const paths = (images ?? []).flatMap((id) => attachedFile(id)?.file ?? []);
      for (const file of paths) files = files.replace(file, toRemote(file, home));
      files = files.replace('saved on this computer', 'copied to this computer');
      sent = send(paths).catch((e) => console.error('Copying attached files:', e instanceof Error ? e.message : e));
    }
    if (files) text = `${files}\n\n${text}`;
    const content = blocks.length ? [...blocks, { type: 'text' as const, text }] : text;
    const message: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: uuid as SDKUserMessage['uuid'] };
    this.ready.push({ message, sent });
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.ready.length) {
        const next = this.ready.shift()!;
        if (next.sent) await next.sent;
        yield next.message;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
  }
}

interface ActiveRun {
  id: string;
  chatId: string;
  seq: number;
  project: Project;
  /** The machine it runs on (LOCAL for this computer), how Claude Code is started there, and the machine to fetch its session from first. */
  machine: string;
  remote?: RemoteLaunch;
  sessionFrom?: string;
  /** The Claude Code login it runs on: its project's when it started, or the one borrowed for it (switch.ts). */
  account: string;
  query?: AgentQuery;
  input: InputStream;
  /** Sent mid-run, waiting for the next turn boundary. */
  queued: QueuedMessage[];
  /** Sent after the input closed (the run is finishing): each starts or joins the next run. */
  late: QueuedMessage[];
  abort: AbortController;
  stopping: boolean;
  listeners: Set<(event: RunEvent) => void>;
  approvals: Map<string, PendingApproval>;
  /** The first prompt was said on a voice call. */
  voice: boolean;
  /** Images attached to the first prompt. */
  images?: string[];
  /** Told to the agent ahead of the first prompt, not shown in the chat. */
  note?: string;
  /** The message being streamed, and its block in progress. */
  messageId?: string;
  draft: Draft | null;
  /** Its result is in and its input closed, but it's still open: Claude Code is waiting on background work. */
  idleSince?: number;
  /** Cut off by a restart: it ends as interrupted, and its queued messages aren't carried over. */
  interrupted?: boolean;
  /** Its end has been recorded: by the agent finishing, or by its process going away without that. */
  finished?: boolean;
  /** Its turn is over but a call is on in its chat: kept open, so the next thing you say starts at once. */
  heldForCall?: boolean;
  /** Background work Claude Code is running for it (shells, subagents), as it last listed it. */
  background: { id: string; description: string; type: string }[];
  /** Its turn is over but that work is still going: kept open, so you can keep talking to it meanwhile. */
  heldForBackground?: boolean;
  /** Ended to carry its chat onto the account borrowed for it since it started, or onto another machine: it finishes as done, not stopped. */
  moved?: boolean;
  /** Where Claude Code writes each background command's output (by task id), its latest lines, and the timer following them. */
  outputs: Map<string, string>;
  tails: Map<string, string>;
  tailTimer?: ReturnType<typeof setInterval>;
  /** A run started only to compact the chat: its prompt is /compact, and there's no reply to show. */
  compactRun: boolean;
  /** The turn going now is a /compact this run sent, not work: its result isn't the run's reply. */
  compactTurn?: boolean;
  /** A compaction is under way, between its start and its boundary: the one sent, or Claude Code's own. */
  compacting?: CompactTrigger;
  /** Compact was asked for while the agent worked: it runs when the work is done. */
  compactWhenDone?: boolean;
  /** The message from another chat's agent it was started for. */
  agentMessage?: InboundMessage;
  /** Its session was on another machine and couldn't be brought over: it starts a new one. */
  sessionLost?: boolean;
  /** Background output being fetched from another machine. */
  tailing?: Set<string>;
  /** The model init reported, and the context the latest top-level response used: a fallback measure. */
  model?: string;
  contextTokens?: number;
  context?: ContextReading;
}

/**
 * How long a run may outlive its Claude Code process. The SDK normally ends the run within a
 * moment of the process exiting; one still open after this never will, and would hold up every
 * restart (and so every update) for good.
 */
const ORPHAN_GRACE_MS = 15_000;

/** A run that's still going, as a restart waiting on it describes it. */
export interface LiveRun {
  runId: string;
  chatId: string;
  project: string;
  title: string;
  /** Finished its turn and waiting on background work it will be woken for; restarting kills that work. */
  background: boolean;
  since: number;
}

/** The in-process MCP server with the messaging tools: its tools are mcp__control-centre__*. */
const MESSAGING_SERVER = 'control-centre';
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'Agent', 'Task'];
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'];
const MAX_TEXT = 4000;
const EVENT_COLUMNS = 'events.rowid AS id, events.run_id, events.seq, events.type, events.data, events.created_at';

interface EventRow {
  id: number;
  run_id: string;
  seq: number;
  type: string;
  data: string;
  created_at: number;
}

/** How many of a chat's runs it opens with, and how many more each "show earlier" brings. */
export const CHAT_PAGE_RUNS = 10;
/** How many runs a chat opens on: enough to fill a phone's screen, so it shows at once. */
export const CHAT_FIRST_RUNS = 4;

/**
 * An unread run (aliased `r`): since you last opened its chat, its agent replied (the run may still
 * be open on background work) or it finished, done or failed. Runs you stopped, ones cut off by a
 * restart and ones that only compacted don't count for finishing.
 */
const SEEN_AT = `COALESCE((SELECT seen_at FROM chat_seen WHERE chat_id = r.chat_id), 0)`;
const UNREAD = `r.prompt <> '/compact'
  AND (r.replied_at > ${SEEN_AT} OR (r.status IN ('done', 'error') AND r.finished_at > ${SEEN_AT}))`;

// How much of a background command's output the chat follows: the last lines of its last few KB.
const TAIL_BYTES = 16_384;
const TAIL_LINES = 30;
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** The last lines of a file as a terminal would show them: colour codes out, and a carriage return redraws its line. */
function tailOf(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return tailText(buf, start > 0);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The last lines of a command's output, as a terminal would show them. `cut`: it starts mid-file. */
function tailText(buf: Buffer, cut: boolean): string {
  let lines = buf
    .toString('utf8')
    .replace(ANSI, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1));
  if (cut) lines = lines.slice(1); // the first may be cut mid-line
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-TAIL_LINES).join('\n');
}

/** A background command's id and output file, from the tool result Claude Code answers its start with. */
function backgroundOutput(text: string): { id: string; file: string } | null {
  const file = /Output is being written to:\s*(\S+\.output)\b/.exec(text)?.[1];
  // Only Claude Code's own task output files.
  if (!file || !/\/tasks\/[\w-]+\.output$/.test(file)) return null;
  const id = /with ID:\s*([\w-]+)/.exec(text)?.[1] ?? file.slice(file.lastIndexOf('/') + 1, -'.output'.length);
  return { id, file };
}

const toEvent = (r: EventRow): RunEvent => ({ id: r.id, seq: r.seq, type: r.type, data: JSON.parse(r.data), at: r.created_at });

/** The first non-empty line of a result, without leading markdown, for list previews. */
function firstLine(text: string | null): string | null {
  const line = text
    ?.split('\n')
    .map((l) => l.replace(/^\s*(#+|[-*>]|\d+\.)\s+/, '').replace(/[*_`]/g, '').trim())
    .find(Boolean);
  return line ? line.slice(0, 200) : null;
}

const SYSTEM_APPEND = [
  'You are being driven from a personal control centre web app, often read on a phone.',
  'For a command that takes more than a minute or two (a build, a download, a long test run), start it in the background',
  '(run_in_background) and end your turn, saying what is running, rather than waiting on it or polling it with sleep loops:',
  'you are woken when it finishes, and the user can keep talking to you meanwhile.',
  'Background the long command itself, not a detached process (nohup, &) plus a loop waiting on it: the user sees a background command\'s output live.',
  'Use subagents (the Agent tool) for independent pieces of work that can run in parallel, or to search widely without filling your context.',
  'Finish every task with a short plain summary: what you did, which files changed, and anything left for the user to decide.',
  // The chat draws these (Markdown in web/src/components.tsx, Viz.tsx), themed for its light and dark modes.
  'The chat draws charts and diagrams, so show things visually whenever a picture explains them better than words:',
  'when you have measured, counted, compared or analysed something (benchmarks, timings, sizes, costs, usage, test results, logs, trends, distributions, query results),',
  'put a chart beside your explanation without being asked, and use a diagram to explain an architecture, a flow, a sequence of calls, a state machine or how parts relate.',
  'Choose the form by the job: bars to compare amounts, lines for change over time, a scatter for a relationship, a histogram for a distribution; one clear visual beats several,',
  'and a couple of numbers or a short list stay as words or a table.',
  'For a chart, write a fenced code block with the language `chart` holding a Vega-Lite v6 JSON spec with its data inline (data.values, real numbers you have, never invented ones).',
  'Leave out width, height, background, colours and fonts: the chat sizes and themes the chart for a phone screen. Give it a short title, axis titles with units, and tooltips;',
  'use at most six colour series (fold the rest into "Other") and one y-axis. Keep category names short, and draw bars horizontally (categories on y) when the names are longer than a word.',
  'Measures in different units go in separate views stacked with vconcat, never side by side; colour bars only when the colour means something beyond the axis label.',
  'For a diagram, write a fenced `mermaid` block, laid out to fit a narrow phone screen (top-down flowcharts, short labels).',
  'For what those cannot draw (maps, images, dense scientific plots), render a PNG with a plotting library (matplotlib through `uv run --with matplotlib` works here),',
  'save it in the folder named by $CONTROL_CENTRE_PLOTS (or the project), and show it with markdown image syntax and its absolute path: ![what it shows](/absolute/path.png).',
].join(' ');

const CALL_QUESTION =
  "The user is on a voice call and can't see a question on screen. Ask it in your spoken reply instead, one short question at a time.";
const SKIPPED_QUESTION = "The user chose not to answer these questions. Carry on with your best judgement, or ask in your reply if you can't.";

function truncate(value: unknown, max = MAX_TEXT): unknown {
  if (typeof value === 'string') {
    return value.length > max ? `${value.slice(0, max)}\n… [${value.length - max} more characters]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => truncate(v, max));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v, max)]));
  }
  return value;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block?.type === 'text') return block.text;
        if (block?.type === 'image') return '[image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export class RunManager {
  private active = new Map<string, ActiveRun>();
  private chatListeners = new Map<string, Set<(event: ChatEvent) => void>>();
  private transientListeners = new Map<string, Set<(event: TransientEvent) => void>>();
  /** Messages between chats' agents: set by the router (messaging.ts) as it starts. */
  inbox?: Inbox;

  constructor(private startAgent: StartAgent) {}

  list(filter: { projectId?: string; live?: boolean; limit?: number } = {}): Run[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.live) where.push(`status IN ('running', 'waiting')`);
    return db
      .prepare(`SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, filter.limit ?? 50) as unknown as Run[];
  }

  get(id: string): Run | undefined {
    return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as Run | undefined;
  }

  events(runId: string, afterSeq = 0): RunEvent[] {
    const rows = db
      .prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE run_id = ? AND seq > ? ORDER BY seq`)
      .all(runId, afterSeq) as unknown as EventRow[];
    return rows.map(toEvent);
  }

  /** The runs in a chat, oldest first. Empty if there is no such chat. */
  chatRuns(chatId: string): Run[] {
    return db.prepare('SELECT * FROM runs WHERE chat_id = ? ORDER BY created_at').all(chatId) as unknown as Run[];
  }

  /** Every event in a chat after the given event id, in the order they happened; only these runs' if given. */
  chatEvents(chatId: string, afterId = 0, runIds?: string[]): ChatEvent[] {
    if (runIds && !runIds.length) return [];
    const only = runIds ? `AND events.run_id IN (${runIds.map(() => '?').join(', ')})` : '';
    const rows = db
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM events JOIN runs ON runs.id = events.run_id
         WHERE runs.chat_id = ? AND events.rowid > ? ${only} ORDER BY events.rowid`,
      )
      .all(chatId, afterId, ...(runIds ?? [])) as unknown as EventRow[];
    return rows.map((r) => ({ ...toEvent(r), runId: r.run_id }));
  }

  /**
   * A page of a long chat: the `count` runs before `beforeRunId` (the latest ones without it), with
   * all their events. A chat opens on its latest runs and loads earlier ones as you ask for them.
   */
  chatPage(chatId: string, count: number, beforeRunId?: string): { runIds: string[]; earlier: number } {
    const all = this.chatRuns(chatId).map((r) => r.id);
    const end = beforeRunId ? Math.max(0, all.indexOf(beforeRunId)) : all.length;
    const start = Math.max(0, end - count);
    return { runIds: all.slice(start, end), earlier: start };
  }

  /** The latest context reading in a chat, for one whose loaded runs don't include it. */
  chatContext(chatId: string): ContextReading | null {
    const row = db
      .prepare(
        `SELECT events.data FROM events JOIN runs ON runs.id = events.run_id
         WHERE runs.chat_id = ? AND events.type = 'context' ORDER BY events.rowid DESC LIMIT 1`,
      )
      .get(chatId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as ContextReading) : null;
  }

  /** A project's chats, most recently active first. */
  chats(projectId: string, limit = 50): ChatSummary[] {
    const rows = db
      .prepare(
        `WITH c AS (
           SELECT chat_id, COUNT(*) AS turns, SUM(cost_usd) AS cost_usd,
                  MAX(COALESCE(finished_at, created_at)) AS updated_at
           FROM runs WHERE project_id = ? GROUP BY chat_id ORDER BY updated_at DESC LIMIT ?
         )
         SELECT c.chat_id AS id, c.turns, c.cost_usd, c.updated_at,
           COALESCE((SELECT title FROM chat_titles WHERE chat_id = c.chat_id),
                    (SELECT prompt FROM runs WHERE chat_id = c.chat_id ORDER BY created_at LIMIT 1)) AS title,
           (SELECT status FROM runs WHERE chat_id = c.chat_id ORDER BY created_at DESC LIMIT 1) AS status,
           (SELECT COALESCE(result, error) FROM runs WHERE chat_id = c.chat_id AND COALESCE(result, error) IS NOT NULL
            ORDER BY created_at DESC LIMIT 1) AS last_output,
           (SELECT COUNT(*) FROM runs r WHERE r.chat_id = c.chat_id AND ${UNREAD}) AS unread
         FROM c ORDER BY c.updated_at DESC`,
      )
      .all(projectId, limit) as unknown as (Omit<ChatSummary, 'preview'> & { last_output: string | null })[];
    return rows.map(({ last_output, ...chat }) => ({ ...chat, preview: firstLine(last_output) }));
  }

  /** The name you gave a chat, or null if it goes by its first message. */
  chatTitle(chatId: string): string | null {
    return (db.prepare('SELECT title FROM chat_titles WHERE chat_id = ?').get(chatId) as { title: string } | undefined)?.title ?? null;
  }

  /** Names a chat; an empty title gives it back its first message as its name. */
  renameChat(chatId: string, title: string): void {
    if (!title) db.prepare('DELETE FROM chat_titles WHERE chat_id = ?').run(chatId);
    else db.prepare('INSERT INTO chat_titles (chat_id, title) VALUES (?, ?) ON CONFLICT (chat_id) DO UPDATE SET title = excluded.title').run(chatId, title);
  }

  /** Deletes a chat: its runs, their events, its name and when you last saw it. Not while an agent works in it. */
  deleteChat(chatId: string): void {
    if ([...this.active.values()].some((run) => run.chatId === chatId)) {
      throw new ValidationError('Stop the agent in this chat first');
    }
    db.prepare('DELETE FROM runs WHERE chat_id = ?').run(chatId);
    db.prepare('DELETE FROM chat_titles WHERE chat_id = ?').run(chatId);
    db.prepare('DELETE FROM chat_seen WHERE chat_id = ?').run(chatId);
    this.calls.delete(chatId);
    this.inbox?.chatDeleted(chatId);
  }

  /** Unread runs in each project's chats. */
  unreadByProject(): Map<string, number> {
    const rows = db.prepare(`SELECT r.project_id, COUNT(*) AS n FROM runs r WHERE ${UNREAD} GROUP BY r.project_id`).all() as {
      project_id: string;
      n: number;
    }[];
    return new Map(rows.map((row) => [row.project_id, row.n]));
  }

  /** You've seen the chat as it is now. */
  markSeen(chatId: string): void {
    db.prepare('INSERT INTO chat_seen (chat_id, seen_at) VALUES (?, ?) ON CONFLICT (chat_id) DO UPDATE SET seen_at = excluded.seen_at').run(
      chatId,
      Date.now(),
    );
  }

  get activeCount(): number {
    return this.active.size;
  }

  /** Every run still going, for a restart that waits on them. */
  liveRuns(): LiveRun[] {
    const title = db.prepare('SELECT prompt, created_at FROM runs WHERE chat_id = ? ORDER BY created_at LIMIT 1');
    const started = db.prepare('SELECT created_at FROM runs WHERE id = ?');
    return [...this.active.values()].map((run) => {
      const first = title.get(run.chatId) as { prompt: string } | undefined;
      const line = (this.chatTitle(run.chatId) ?? first?.prompt ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
      return {
        runId: run.id,
        chatId: run.chatId,
        project: run.project.name,
        title: line.length > 80 ? `${line.slice(0, 79)}…` : line,
        background: run.idleSince !== undefined,
        since: run.idleSince ?? (started.get(run.id) as { created_at: number }).created_at,
      };
    });
  }

  /**
   * The service is restarting now: every live run ends as interrupted (a reply carries the chat on)
   * and its agent is stopped, along with any background work it started.
   */
  interruptAll(): number {
    const live = [...this.active.values()];
    for (const run of live) {
      run.interrupted = true;
      run.stopping = true;
      for (const pending of run.approvals.values()) pending.resolve({ decision: 'deny', message: 'The control centre restarted' });
      db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run('interrupted', Date.now(), run.id);
      this.emit(run, 'status', { status: 'interrupted' });
      run.abort.abort();
    }
    return live.length;
  }

  /** Runs on the account a switch borrowed, for projects it moved. */
  runningOnSwitch(s: AccountSwitch): number {
    return [...this.active.values()].filter((run) => run.account === s.to && run.project.account === s.from).length;
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  isChatActive(chatId: string): boolean {
    return [...this.active.values()].some((run) => run.chatId === chatId);
  }

  /**
   * Where a chat's agent is, for a message from another chat: idle (no run), held between turns (for
   * a call or background work), working (it takes messages at its next step), or closing (its input
   * has closed; a message waits for it to end).
   */
  chatState(chatId: string): 'idle' | 'held' | 'working' | 'closing' {
    const run = [...this.active.values()].find((r) => r.chatId === chatId);
    if (!run) return 'idle';
    if (run.input.closed || run.stopping) return 'closing';
    return run.heldForCall || run.heldForBackground ? 'held' : 'working';
  }

  /** A run held between turns takes what's waiting for it from other chats, starting a turn. */
  wake(chatId: string): boolean {
    const run = [...this.active.values()].find((r) => r.chatId === chatId);
    if (!run || !(run.heldForCall || run.heldForBackground)) return false;
    if (!this.deliver(run, true)) return false;
    run.heldForCall = run.heldForBackground = false;
    return true;
  }

  /**
   * Adds an event to a chat: to its running run, or after the end of its latest one. For what
   * happens to a chat from outside its runs, such as a message it sent being delivered.
   */
  emitToChat(chatId: string, type: string, data: Record<string, unknown>): number | undefined {
    const active = [...this.active.values()].find((r) => r.chatId === chatId);
    if (active) return this.emit(active, type, data);
    const last = db.prepare('SELECT id FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1').get(chatId) as { id: string } | undefined;
    if (!last) return undefined;
    const { seq } = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE run_id = ?').get(last.id) as { seq: number };
    const at = Date.now();
    const { lastInsertRowid } = db
      .prepare('INSERT INTO events (run_id, seq, type, data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(last.id, seq, type, JSON.stringify(data), at);
    const event: ChatEvent = { id: Number(lastInsertRowid), seq, type, data, at, runId: last.id };
    for (const listener of this.chatListeners.get(chatId) ?? []) listener(event);
    return event.id;
  }

  /** Subscribe to every new event in a chat, including runs that join it later. */
  subscribeChat(chatId: string, listener: (event: ChatEvent) => void): () => void {
    let listeners = this.chatListeners.get(chatId);
    if (!listeners) this.chatListeners.set(chatId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.chatListeners.delete(chatId);
    };
  }

  /** Subscribe to a chat's live output deltas, which aren't stored. */
  subscribeTransient(chatId: string, listener: (event: TransientEvent) => void): () => void {
    let listeners = this.transientListeners.get(chatId);
    if (!listeners) this.transientListeners.set(chatId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.transientListeners.delete(chatId);
    };
  }

  /**
   * The block each of a chat's runs is writing now, in full, and the latest lines of its background
   * commands: what a client that just connected has missed.
   */
  drafts(chatId: string): TransientEvent[] {
    const runs = [...this.active.values()].filter((run) => run.chatId === chatId);
    const at = Date.now();
    return [
      ...runs
        .filter((run) => run.draft)
        .map((run): TransientEvent => ({
          type: run.draft!.kind === 'text' ? 'text_delta' : 'thinking',
          key: run.draft!.key,
          offset: 0,
          text: run.draft!.text,
          runId: run.id,
          at,
        })),
      ...runs.flatMap((run) =>
        [...run.tails].map(([key, text]): TransientEvent => ({ type: 'background_output', key, offset: 0, text, runId: run.id, at })),
      ),
    ];
  }

  /** Follows the output of the run's background commands while any run, passing on their latest lines when they change. */
  private followOutput(run: ActiveRun): void {
    if (run.tailTimer || !run.background.length) return;
    const tick = () => {
      const live = new Set(run.background.map((t) => t.id));
      for (const id of run.tails.keys()) if (!live.has(id)) run.tails.delete(id);
      if (!live.size || run.finished) {
        clearInterval(run.tailTimer);
        run.tailTimer = undefined;
        return;
      }
      for (const id of live) {
        const file = run.outputs.get(id);
        if (file && run.remote) {
          this.followRemote(run, id, file);
          continue;
        }
        const tail = file && tailOf(file);
        if (!tail || tail === run.tails.get(id)) continue;
        run.tails.set(id, tail);
        this.transient(run, 'background_output', id, 0, tail);
      }
    };
    run.tailTimer = setInterval(tick, 1000);
    tick();
  }

  /** A background command's output on another machine, fetched over SSH a request at a time. */
  private followRemote(run: ActiveRun, id: string, file: string): void {
    run.tailing ??= new Set();
    if (run.tailing.has(id)) return;
    run.tailing.add(id);
    void remoteTail(run.machine, file, TAIL_BYTES)
      .then((buf) => {
        const tail = buf && tailText(buf, buf.length >= TAIL_BYTES);
        if (!tail || tail === run.tails.get(id) || run.finished) return;
        run.tails.set(id, tail);
        this.transient(run, 'background_output', id, 0, tail);
      })
      .finally(() => run.tailing?.delete(id));
  }

  private transient(run: ActiveRun, type: TransientEvent['type'], key: string, offset: number, text: string): void {
    const listeners = this.transientListeners.get(run.chatId);
    if (!listeners) return;
    const event: TransientEvent = { type, key, offset, text, runId: run.id, at: Date.now() };
    for (const listener of listeners) listener(event);
  }

  /** Subscribe to live events. Returns an unsubscribe function, or null if the run has finished. */
  subscribe(runId: string, listener: (event: RunEvent) => void): (() => void) | null {
    const run = this.active.get(runId);
    if (!run) return null;
    run.listeners.add(listener);
    return () => run.listeners.delete(listener);
  }

  /**
   * Starts a run. With a chatId it is a follow-up: it resumes the chat's latest session and
   * defaults to the chat's last permissions and model.
   */
  start(
    project: Project,
    prompt: string,
    opts: {
      chatId?: string;
      profile?: Profile;
      model?: string | null;
      effort?: EffortLevel | null;
      voice?: boolean;
      images?: string[];
      /** Only compact the chat: the follow-up's prompt is /compact. */
      compact?: boolean;
      /** Context only the agent sees, ahead of the first prompt (the task a chat was started from). */
      note?: string;
      /** A new session in this chat, not a resume: the agent has none of the chat so far. */
      fresh?: boolean;
      /** Started to read a message from another chat's agent: that's its input, not a prompt of yours. */
      agentMessage?: InboundMessage;
      /** The machine to run on (machines.ts); otherwise where the chat last ran, or this computer. */
      machine?: string;
    } = {},
  ): Run {
    if (!prompt.trim() && !opts.images?.length) throw new ValidationError('Prompt is empty');
    // An attachment on its own still needs words, for the chat's title and for the agent.
    if (!prompt.trim()) prompt = attachmentsOnly(opts.images!);

    let resumeFrom: string | null = null;
    let last: Run | undefined;
    if (opts.chatId) {
      const chatRuns = this.chatRuns(opts.chatId);
      if (!chatRuns.length) throw new ValidationError('Chat not found');
      if (chatRuns[0].project_id !== project.id) throw new ValidationError('That chat belongs to another project');
      if (this.isChatActive(opts.chatId)) throw new ValidationError('The agent is still working in this chat');
      last = chatRuns[chatRuns.length - 1];
      resumeFrom = opts.fresh ? null : (chatRuns.findLast((r) => r.session_id)?.session_id ?? null);
    }
    if (this.active.size >= config.maxConcurrentRuns) {
      throw new ValidationError(`Already running ${this.active.size} agents (limit ${config.maxConcurrentRuns})`);
    }

    const now = Date.now();
    const id = randomUUID();
    // Where it runs: the machine picked in the composer, else where the chat last ran.
    const machine = opts.machine ?? last?.machine ?? LOCAL;
    // The session it resumes lives on the machine that last ran it: if that's another, it's copied over first.
    const sessionRun = resumeFrom ? this.chatRuns(opts.chatId!).findLast((r) => r.session_id === resumeFrom) : undefined;
    const sessionFrom = sessionRun && (sessionRun.machine ?? LOCAL) !== machine ? (sessionRun.machine ?? LOCAL) : undefined;
    const run: Run = {
      id,
      project_id: project.id,
      chat_id: opts.chatId ?? id,
      session_id: null,
      resumed_from: resumeFrom,
      prompt: prompt.trim(),
      profile: opts.profile ?? last?.profile ?? project.profile,
      model: opts.model !== undefined ? opts.model || null : last ? last.model : project.model,
      effort: opts.effort !== undefined ? opts.effort || null : (last?.effort ?? null),
      fast: 0,
      status: 'running',
      result: null,
      error: null,
      cost_usd: null,
      duration_ms: null,
      num_turns: null,
      created_at: now,
      finished_at: null,
      replied_at: null,
      agent_message: opts.agentMessage?.id ?? null,
      tokens: null,
      machine: machine === LOCAL ? null : machine,
    };
    db.prepare(
      `INSERT INTO runs (id, project_id, chat_id, resumed_from, prompt, profile, model, effort, fast, status, created_at, agent_message, machine)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(run.id, run.project_id, run.chat_id, run.resumed_from, run.prompt, run.profile, run.model, run.effort, run.fast, run.status, now, run.agent_message, run.machine);

    const active: ActiveRun = {
      id: run.id,
      chatId: run.chat_id,
      seq: 0,
      project,
      machine,
      sessionFrom,
      account: effectiveAccount(project.account),
      input: new InputStream(),
      queued: [],
      late: [],
      voice: Boolean(opts.voice),
      images: opts.images,
      note: opts.note,
      agentMessage: opts.agentMessage,
      compactRun: Boolean(opts.compact),
      background: [],
      outputs: new Map(),
      tails: new Map(),
      draft: null,
      abort: new AbortController(),
      stopping: false,
      listeners: new Set(),
      approvals: new Map(),
    };
    this.active.set(run.id, active);

    void this.execute(active, project, run);
    return run;
  }

  /**
   * A message for a chat. With a run going it joins that run: the agent sees it at its next turn
   * boundary, as in Claude Code. With none, or if the run ends first, it starts the next run.
   */
  postMessage(project: Project, chatId: string, text: string, opts: MessageOptions = {}): { run?: Run; eventId?: number } {
    const trimmed = text.trim() || (opts.images?.length ? attachmentsOnly(opts.images) : '');
    if (!trimmed) throw new ValidationError('Message is empty');
    const active = [...this.active.values()].find((r) => r.chatId === chatId);
    if (!active) return { run: this.start(project, trimmed, { chatId, ...opts }) };

    const uuid = randomUUID();
    const eventId = this.emit(active, 'user_message', { uuid, text: trimmed, queued: true, voice: opts.voice || undefined, images: opts.images });
    const message: QueuedMessage = { eventId, uuid, text: trimmed, opts };
    if (active.input.closed) active.late.push(message);
    else active.queued.push(message);
    // Between turns, kept open for a call or for background work: it goes straight in.
    if (active.heldForCall || active.heldForBackground) {
      active.heldForCall = active.heldForBackground = false;
      this.deliver(active);
    }
    return { eventId };
  }

  /** Cancels a message that hasn't reached the agent yet. False once it has, or if there's no such message. */
  cancelMessage(chatId: string, eventId: number): boolean {
    for (const run of this.active.values()) {
      if (run.chatId !== chatId) continue;
      for (const list of [run.queued, run.late]) {
        const i = list.findIndex((m) => m.eventId === eventId);
        if (i === -1) continue;
        list.splice(i, 1);
        this.emit(run, 'user_message_cancelled', { eventId });
        return true;
      }
    }
    return false;
  }

  /**
   * Compacts a chat's conversation, as /compact does in Claude Code. With no run going it starts a
   * follow-up that only compacts; between turns on a call it compacts now; while the agent works it
   * compacts once the work is done, never in the middle of it.
   */
  compact(project: Project, chatId: string): { run?: Run; when: 'now' | 'after' } {
    const active = [...this.active.values()].find((r) => r.chatId === chatId);
    if (!active) return { run: this.start(project, '/compact', { chatId, compact: true }), when: 'now' };
    if (active.compacting || active.compactTurn) return { when: 'now' };
    if (active.input.closed || active.stopping) throw new ValidationError('The agent is finishing up. Try again in a moment.');
    if (active.heldForCall || active.heldForBackground) {
      active.heldForCall = active.heldForBackground = false;
      this.sendCompact(active, 'manual');
      return { when: 'now' };
    }
    active.compactWhenDone = true;
    return { when: 'after' };
  }

  /** Sends /compact into the run as its next turn. */
  private sendCompact(run: ActiveRun, trigger: CompactTrigger): void {
    run.compactWhenDone = false;
    run.compactTurn = true;
    run.compacting = trigger;
    this.emit(run, 'compacting', { trigger, percent: run.context?.percent });
    run.input.push(randomUUID(), '/compact');
  }

  /**
   * Nothing is queued after a turn. A call keeps the run open, so the next thing said starts at
   * once. Otherwise a long conversation (or one you asked to compact) compacts now, even if
   * background work keeps the run open: a dev server can run for days, and the run would never
   * wrap up to compact. Then background work keeps the run open, so you can talk to the agent
   * while it runs (Claude Code wakes the agent itself when the work finishes), or the run wraps up.
   * `compacted`: the turn that just ended was a compaction, so it's done.
   */
  private rest(run: ActiveRun, compacted: boolean): void {
    if (this.callOn(run.chatId)) run.heldForCall = true;
    else if (this.compactDue(run, compacted)) this.sendCompact(run, run.compactWhenDone ? 'manual' : 'auto');
    else if (run.background.length) {
      run.heldForBackground = true;
      run.idleSince = Date.now();
    } else this.wrapUp(run);
  }

  /** Whether to compact before resting: you asked, or the context is past AUTO_COMPACT_PERCENT. */
  private compactDue(run: ActiveRun, compacted: boolean): boolean {
    if (compacted || run.stopping) return false;
    const limit = config.autoCompactPercent;
    return Boolean(run.compactWhenDone) || (limit > 0 && (run.context?.percent ?? 0) >= limit);
  }

  /** Background work went quiet while the run was held for it: normally the agent wakes; if not, wrap up. */
  private backgroundDone(run: ActiveRun): void {
    setTimeout(() => {
      if (run.finished || !run.heldForBackground || run.background.length || run.input.closed) return;
      run.heldForBackground = false;
      this.rest(run, false);
    }, 30_000).unref();
  }

  /** The run has nothing more to do: close its input so it finishes. */
  private wrapUp(run: ActiveRun): void {
    run.input.close();
    run.idleSince = Date.now();
  }

  // --- Calls ---------------------------------------------------------------------------
  // While a call is on, its chat's run stays open between turns (heldForCall). The call screen
  // says it's on every 20 seconds; one not heard from for 45 is taken as over.

  private calls = new Map<string, number>();
  private callSweep = setInterval(() => {
    const now = Date.now();
    for (const [chatId, until] of this.calls) if (until < now) this.callOver(chatId);
  }, 10_000).unref();

  private callOn(chatId: string): boolean {
    return (this.calls.get(chatId) ?? 0) > Date.now();
  }

  /** A call in this chat is going (again), or has ended. */
  markCall(chatId: string, on: boolean): void {
    if (on) this.calls.set(chatId, Date.now() + 45_000);
    else this.callOver(chatId);
  }

  private callOver(chatId: string): void {
    this.calls.delete(chatId);
    for (const run of this.active.values()) {
      if (run.chatId !== chatId || !run.heldForCall) continue;
      run.heldForCall = false;
      this.rest(run, false);
    }
  }

  /**
   * Hands every queued message to the agent: called at turn boundaries. Yours go first, then any
   * from other chats' agents. `startsTurn`: the agent is between turns, so one from another agent
   * would start a turn, which the router allows only within its limits. Returns how many went in.
   */
  private deliver(run: ActiveRun, startsTurn = false): number {
    if (run.input.closed || run.stopping) return 0;
    if (this.standingIn(run)) {
      if (run.queued.length) this.moveAccount(run);
      return 0;
    }
    if (this.leaving(run)) {
      this.moveMachine(run);
      return 0;
    }
    let handed = 0;
    for (const message of run.queued.splice(0)) {
      run.input.push(message.uuid, forAgent(message.text, message.opts.voice, message.opts.cutOff), message.opts.images);
      this.emit(run, 'user_message_delivered', { eventId: message.eventId });
      handed++;
    }
    for (const message of this.inbox?.take(run.chatId, run.id, startsTurn && !handed) ?? []) {
      this.emit(run, 'agent_message', { direction: 'in', id: message.id, peerChat: message.fromChat, peerAddress: message.from, body: message.body, replyTo: message.replyTo });
      run.input.push(randomUUID(), forAgentMessage(message));
      handed++;
    }
    // Its sends that failed meanwhile, told along with what it's being given.
    const notice = handed ? this.inbox?.notices(run.chatId) : null;
    if (notice) run.input.push(randomUUID(), notice);
    return handed;
  }

  /**
   * The run is on its project's own account, which has since borrowed another (switch.ts): its
   * Claude Code process keeps the login it started with, so anything sent into it would hit the
   * limit the switch was made for.
   */
  private standingIn(run: ActiveRun): boolean {
    return run.account === run.project.account && effectiveAccount(run.project.account) !== run.account;
  }

  /** Ends the run, so what's queued starts the chat's next run, on the borrowed account. Background work it holds ends with it. */
  private moveAccount(run: ActiveRun): void {
    const label = (id: string) => ACCOUNTS.find((a) => a.id === id)?.label ?? id;
    this.emit(run, 'account_moved', { from: label(run.account), to: label(effectiveAccount(run.project.account)), background: run.background.length });
    run.moved = true;
    void this.stop(run.id);
  }

  /** A message waiting for it was sent for another machine than the one it runs on. */
  private leaving(run: ActiveRun): boolean {
    return run.queued.some((m) => m.opts.machine !== undefined && m.opts.machine !== run.machine);
  }

  /** Ends the run, so what's queued starts the chat's next run on the machine it was sent for. Background work it holds ends with it. */
  private moveMachine(run: ActiveRun): void {
    const to = run.queued.find((m) => m.opts.machine !== undefined && m.opts.machine !== run.machine)!.opts.machine!;
    this.emit(run, 'machine_moved', { from: machineName(run.machine), to: machineName(to), background: run.background.length });
    run.moved = true;
    void this.stop(run.id);
  }

  resolveApproval(runId: string, approvalId: string, decision: ApprovalDecision, message?: string, answers?: Answers): boolean {
    const pending = this.active.get(runId)?.approvals.get(approvalId);
    if (!pending) return false;
    pending.resolve({ decision, message, answers });
    return true;
  }

  async stop(runId: string): Promise<boolean> {
    const run = this.active.get(runId);
    if (!run) return false;
    run.stopping = true;
    for (const pending of run.approvals.values()) pending.resolve({ decision: 'deny', message: 'Run stopped' });
    // Its turn is over and its input closed (it's waiting on background work, or finishing): an
    // interrupt can't reach Claude Code any more, so end it now, along with that work.
    if (run.input.closed) {
      run.abort.abort();
      return true;
    }
    // Otherwise interrupt the turn, and abort if that doesn't end it soon. The interrupt may never
    // answer, so the abort is set first.
    setTimeout(() => run.abort.abort(), 3000).unref();
    try {
      await Promise.race([run.query?.interrupt(), new Promise((resolve) => setTimeout(() => resolve(undefined), 3000))]);
    } catch {
      // the abort follows
    }
    return true;
  }

  // ---------------------------------------------------------------------------

  private emit(run: ActiveRun, type: string, data: Record<string, unknown>): number {
    const seq = ++run.seq;
    const at = Date.now();
    const { lastInsertRowid } = db
      .prepare('INSERT INTO events (run_id, seq, type, data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(run.id, seq, type, JSON.stringify(data), at);
    const event: RunEvent = { id: Number(lastInsertRowid), seq, type, data, at };
    for (const listener of run.listeners) listener(event);
    const chatListeners = this.chatListeners.get(run.chatId);
    if (chatListeners) {
      const chatEvent: ChatEvent = { ...event, runId: run.id };
      for (const listener of chatListeners) listener(chatEvent);
    }
    return event.id;
  }

  private setStatus(run: ActiveRun, status: RunStatus): void {
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id);
    this.emit(run, 'status', { status });
  }

  private buildOptions(active: ActiveRun, project: Project, run: Run): Options {
    mkdirSync(plotsDir(), { recursive: true });
    mkdirSync(filesDir(), { recursive: true });
    const options: Options = {
      cwd: project.path,
      // Files attached to messages are kept outside the project: it may read them there.
      additionalDirectories: [filesDir()],
      abortController: active.abort,
      settingSources: ['user', 'project', 'local'], // loads CLAUDE.md and your Claude Code settings
      // What the project is, and for a repo without a CLAUDE.md, what Claude Code wouldn't otherwise load.
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: [SYSTEM_APPEND, this.inbox?.systemNote(active.chatId), projectBrief(project)].filter(Boolean).join('\n\n'),
      },
      // The run's id lets `scripts/service.sh deploy` tell its own run from the others a restart waits on.
      // CONTROL_CENTRE_PLOTS: where it can save plots it shows in its reply (served by /api/files).
      // On the project's Claude Code login (accounts.ts).
      // CONTROL_CENTRE_CHAT_ADDRESS: where other chats' agents send to reach this one (messaging.ts).
      env: {
        ...accountEnv(active.account),
        CLAUDE_AGENT_SDK_CLIENT_APP: 'control-centre/0.1',
        CONTROL_CENTRE_RUN_ID: active.id,
        CONTROL_CENTRE_PLOTS: plotsDir(),
        ...(this.inbox && { CONTROL_CENTRE_CHAT_ADDRESS: this.inbox.address(active.chatId) }),
      },
      canUseTool: (toolName, input, { signal, suggestions }) =>
        this.requestApproval(active, toolName, input, signal, suggestions),
      // A finished tool call is a turn boundary: Claude Code waits for these hooks before its next
      // request, and folds in any message written to the input before they return.
      hooks: { PostToolUse: [this.boundaryHook(active)], PostToolUseFailure: [this.boundaryHook(active)] },
      // Start Claude Code as the SDK would, but watch the process, so a run never outlives it.
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
        // On another machine: the same Claude Code, started there over SSH.
        const remote = active.remote;
        const child = remote
          ? launch(remote, active.id, { args: cliArgs(command, args), cwd, env })
          : spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        // The SDK aborts only after closing its input and a grace period: end ssh, and Claude Code there.
        if (remote) {
          signal.addEventListener(
            'abort',
            () => {
              child.kill('SIGTERM');
              stopRemote(remote, active.id);
            },
            { once: true },
          );
        }
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));
        child.on('error', () => {}); // the SDK sees spawn failures through the streams
        child.on('exit', (code, sig) => this.processGone(active, code ?? sig ?? 'unknown', stderr));
        return child;
      },
    };
    if (run.model) options.model = run.model;
    if (run.effort) options.effort = run.effort;
    // On a call: medium, so chat gets quick answers and adaptive thinking still kicks in for real work.
    if (active.voice && !run.effort) options.effort = 'medium';
    // Stream output as it's written, with a summary of the model's thinking, as Claude Code shows it.
    options.includePartialMessages = true;
    if (supportsAdaptiveThinking(run.model)) options.thinking = { type: 'adaptive', display: 'summarized' };
    if (run.resumed_from && !active.sessionLost) options.resume = run.resumed_from;
    if (config.maxBudgetUsd !== undefined) options.maxBudgetUsd = config.maxBudgetUsd;
    // Listing chats and messaging their agents: the control centre's own tools, allowed in every profile.
    const messaging = this.inbox ? [`mcp__${MESSAGING_SERVER}__list_chats`, `mcp__${MESSAGING_SERVER}__send_message`] : [];
    if (this.inbox) options.mcpServers = { [MESSAGING_SERVER]: this.inbox.tools({ chatId: active.chatId, runId: active.id }) };

    switch (run.profile) {
      case 'auto':
        options.permissionMode = 'auto';
        break;
      case 'full':
        options.permissionMode = 'bypassPermissions';
        options.allowDangerouslySkipPermissions = true;
        break;
      case 'edits':
        options.permissionMode = 'acceptEdits';
        options.allowedTools = READ_TOOLS;
        break;
      case 'ask':
        options.permissionMode = 'default';
        options.allowedTools = READ_TOOLS;
        break;
      case 'readonly':
        options.permissionMode = 'dontAsk';
        options.allowedTools = READ_TOOLS;
        options.disallowedTools = WRITE_TOOLS;
        delete options.canUseTool;
        break;
    }
    options.allowedTools = [...(options.allowedTools ?? []), ...messaging];
    // On another machine, its paths are under that machine's home folder.
    const remote = active.remote;
    if (remote) {
      const prompt = options.systemPrompt;
      if (prompt && !Array.isArray(prompt) && typeof prompt === 'object' && prompt.type === 'preset' && prompt.append) prompt.append = rehome(prompt.append, homedir(), remote.home);
      options.additionalDirectories = options.additionalDirectories?.map((dir) => toRemote(dir, remote.home));
    }
    return options;
  }

  private boundaryHook(active: ActiveRun): HookCallbackMatcher {
    return {
      hooks: [
        async () => {
          // On an account that's out of usage now: what's queued waits for the turn to end, then moves.
          // One sent for another machine waits for the turn to end, then starts a run there.
          if (!this.standingIn(active) && !this.leaving(active)) this.deliver(active);
          // Let the SDK write the messages before this hook's answer, so they arrive first.
          await new Promise((resolve) => setImmediate(resolve));
          return {};
        },
      ],
    };
  }

  private requestApproval(
    run: ActiveRun,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    suggestions?: PermissionUpdate[],
  ): Promise<PermissionResult> {
    const asking = toolName === 'AskUserQuestion';
    // A call has no screen to pick from: the agent asks out loud instead.
    if (asking && this.callOn(run.chatId)) {
      return Promise.resolve({ behavior: 'deny', message: CALL_QUESTION });
    }
    const approvalId = randomUUID();
    this.emit(run, 'approval', { approvalId, toolName, input: truncate(input) });
    this.setStatus(run, 'waiting');

    return new Promise<PermissionResult>((resolve) => {
      const finish = ({ decision, message, answers }: { decision: ApprovalDecision; message?: string; answers?: Answers }) => {
        if (!run.approvals.delete(approvalId)) return;
        this.emit(run, 'approval_resolved', { approvalId, decision, ...(answers && { answers }) });
        if (!run.stopping && run.approvals.size === 0) this.setStatus(run, 'running');

        // The agent's questions are answered, not allowed: Claude Code reads the answers from the input.
        if (asking) {
          if (decision === 'answer' && answers) resolve({ behavior: 'allow', updatedInput: { ...input, answers } });
          else resolve({ behavior: 'deny', message: message?.trim() || (decision === 'deny' ? SKIPPED_QUESTION : CALL_QUESTION) });
          return;
        }
        if (decision === 'deny' || decision === 'answer') {
          resolve({ behavior: 'deny', message: message?.trim() || 'The user denied this from the control centre.' });
          return;
        }
        // "Allow for session" applies the SDK's suggested rules, kept to this session only
        // so nothing is written into the project's settings files.
        const updatedPermissions =
          decision === 'allow_session'
            ? suggestions?.map((s) => ({ ...s, destination: 'session' as const }))
            : undefined;
        resolve({ behavior: 'allow', updatedInput: input, updatedPermissions });
      };
      run.approvals.set(approvalId, { resolve: finish });
      signal.addEventListener('abort', () => finish({ decision: 'deny', message: 'Aborted' }), { once: true });
    });
  }

  private handleMessage(active: ActiveRun, run: Run, message: SDKMessage): void {
    // Loose access on purpose: the SDK's message union is large and grows between versions.
    const m = message as any;
    // The agent is at work again: woken by finished background work, or by a message.
    if (m.type === 'assistant' || m.type === 'stream_event') {
      active.idleSince = undefined;
      active.heldForBackground = false;
    }
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          run.session_id = m.session_id;
          db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run(m.session_id, run.id);
          this.emit(active, 'init', {
            sessionId: m.session_id,
            model: m.model,
            cwd: m.cwd,
            permissionMode: m.permissionMode,
            tools: Array.isArray(m.tools) ? m.tools.length : undefined,
          });
          active.model = m.model;
        } else if (m.subtype === 'status') {
          // Claude Code compacting on its own (its context is nearly full) says so here.
          if (m.status === 'compacting' && !active.compacting) {
            active.compacting = 'limit';
            this.emit(active, 'compacting', { trigger: 'limit', percent: active.context?.percent });
          }
          if (m.compact_result === 'failed' && active.compacting) {
            this.emit(active, 'compacted', { trigger: active.compacting, error: m.compact_error || 'Compacting failed' });
            active.compacting = undefined;
          }
        } else if (m.subtype === 'background_tasks_changed') {
          // The whole set each time. Watchers and the like aren't work anyone is waiting on.
          const tasks = (Array.isArray(m.tasks) ? m.tasks : [])
            .filter((t: any) => !t.ambient)
            .map((t: any) => ({ id: String(t.task_id), description: String(t.description ?? ''), type: String(t.task_type ?? '') }));
          const same = tasks.length === active.background.length && tasks.every((t: { id: string }, i: number) => t.id === active.background[i].id);
          active.background = tasks;
          if (!same) this.emit(active, 'background', { tasks });
          this.followOutput(active);
          if (!tasks.length && active.heldForBackground) this.backgroundDone(active);
        } else if (m.subtype === 'compact_boundary') {
          const meta = m.compact_metadata ?? {};
          this.emit(active, 'compacted', {
            trigger: active.compacting ?? (meta.trigger === 'manual' ? 'manual' : 'limit'),
            preTokens: meta.pre_tokens,
            postTokens: meta.post_tokens,
          });
          active.compacting = undefined;
          active.contextTokens = typeof meta.post_tokens === 'number' ? meta.post_tokens : undefined;
        }
        break;

      case 'stream_event': {
        // Compacting writes a summary for Claude Code, not a reply.
        if (m.parent_tool_use_id || active.compactTurn || active.compacting) break;
        this.onStreamEvent(active, m.event);
        break;
      }

      case 'assistant': {
        if (m.parent_tool_use_id) break; // subagent internals — the Agent tool call itself is shown
        active.draft = null; // the complete block is stored below; the live draft has done its job
        if (active.compactTurn) break; // compacting: nothing in it is a reply
        const usage = m.message?.usage;
        if (usage) active.contextTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
        for (const block of m.message?.content ?? []) {
          if (block.type === 'text' && block.text?.trim()) {
            this.emit(active, 'text', { text: block.text });
          } else if (block.type === 'tool_use') {
            this.emit(active, 'tool_use', { id: block.id, name: block.name, input: truncate(block.input) });
          }
        }
        break;
      }

      case 'user': {
        if (m.parent_tool_use_id) break;
        const content = m.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type === 'tool_result') {
            const text = toolResultText(block.content);
            this.emit(active, 'tool_result', {
              toolUseId: block.tool_use_id,
              isError: Boolean(block.is_error),
              output: truncate(text, 3000),
            });
            // A command sent to the background: follow its output, to show while it runs.
            const output = backgroundOutput(text);
            if (output) {
              active.outputs.set(output.id, output.file);
              this.followOutput(active);
            }
          }
        }
        break;
      }

      case 'rate_limit_event':
        recordRateLimit(active.account, m.rate_limit_info);
        break;

      case 'result': {
        if (active.compactTurn) {
          // The /compact this run sent has finished. It isn't the run's reply: keep that, add the cost.
          db.prepare('UPDATE runs SET cost_usd = COALESCE(?, cost_usd) WHERE id = ?').run(m.total_cost_usd ?? null, run.id);
          const failed = Boolean(m.is_error) || m.subtype !== 'success';
          if (active.compacting) {
            this.emit(active, 'compacted', { trigger: active.compacting, error: failed ? m.errors?.join('\n') || 'Compacting failed' : undefined });
            active.compacting = undefined;
          }
          if (active.compactRun) run.status = failed ? 'error' : 'done';
          break;
        }
        const isError = Boolean(m.is_error) || m.subtype !== 'success';
        const resultText: string | null = typeof m.result === 'string' ? m.result : null;
        const errorText: string | null = isError
          ? (Array.isArray(m.errors) && m.errors.length ? m.errors.join('\n') : null) ?? resultText ?? m.subtype
          : null;
        // Tokens across its models, counted as its cost is: for what agent-started turns use.
        const usage = Object.values((m.modelUsage ?? {}) as Record<string, Record<string, number | undefined>>);
        const tokens = usage.length
          ? usage.reduce((n, u) => n + (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0), 0)
          : null;
        db.prepare(
          `UPDATE runs SET session_id = COALESCE(?, session_id), result = ?, error = ?, cost_usd = ?,
           duration_ms = ?, num_turns = ?, tokens = COALESCE(?, tokens) WHERE id = ?`,
        ).run(m.session_id ?? null, resultText, errorText, m.total_cost_usd ?? null, m.duration_ms ?? null, m.num_turns ?? null, tokens, run.id);
        // A reply to read, unless it's a stop cutting the agent off or it's about to carry on with what's queued.
        if (!active.stopping && !active.interrupted && !active.queued.length) {
          db.prepare('UPDATE runs SET replied_at = ? WHERE id = ?').run(Date.now(), run.id);
        }
        this.emit(active, 'result', {
          subtype: m.subtype,
          isError,
          result: resultText,
          error: errorText,
          costUsd: m.total_cost_usd,
          durationMs: m.duration_ms,
          numTurns: m.num_turns,
        });
        run.status = isError ? 'error' : 'done';
        break;
      }
    }
  }

  /**
   * A turn is over: measure the context, then decide what's next. Anything queued starts the next
   * turn of this run; a call keeps it open; otherwise it wraps up (compacting first if it's long)
   * and finishes. A message sent after the input closes becomes a follow-up run. While stopping,
   * nothing new goes in: queued messages wait for the next run instead.
   */
  private async afterTurn(active: ActiveRun, result: any): Promise<void> {
    const compacted = Boolean(active.compactTurn);
    active.compactTurn = false;
    // Plots it saved on another machine, brought here so the chat keeps them.
    if (active.remote) void pullPlots(active.machine).catch(() => {});
    if (!active.stopping && !active.input.closed) await this.measureContext(active, result);
    if (active.stopping || active.input.closed) {
      active.input.close();
      active.idleSince = Date.now();
      return;
    }
    // Yours first; else a message from another chat's agent may start the next turn; else rest.
    if (active.queued.length) this.deliver(active);
    else if (!this.deliver(active, true)) this.rest(active, compacted);
  }

  /** How full the context is now, as Claude Code counts it (or from the last response), stored for the chat. */
  private async measureContext(active: ActiveRun, result: any): Promise<void> {
    let reading: ContextReading | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const usage = await Promise.race([
        active.query?.getContextUsage?.({ detail: 'summary' }),
        new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), 5000))),
      ]).finally(() => clearTimeout(timer));
      if (usage && usage.maxTokens > 0) {
        reading = { tokens: usage.totalTokens, max: usage.maxTokens, percent: Math.round((usage.totalTokens / usage.maxTokens) * 100) };
      }
    } catch {
      // fall back to the last response's usage
    }
    if (!reading && active.contextTokens) {
      const models = Object.entries((result?.modelUsage ?? {}) as Record<string, { contextWindow?: number }>);
      const max = models.find(([name]) => name === active.model)?.[1].contextWindow ?? Math.max(0, ...models.map(([, u]) => u.contextWindow ?? 0));
      if (max > 0) reading = { tokens: active.contextTokens, max, percent: Math.round((active.contextTokens / max) * 100) };
    }
    if (!reading) return;
    active.context = reading;
    this.emit(active, 'context', { ...reading });
  }

  /** A streaming event: track the block being written and pass on what it adds. */
  private onStreamEvent(active: ActiveRun, e: any): void {
    switch (e?.type) {
      case 'message_start':
        active.messageId = e.message?.id ?? randomUUID();
        active.draft = null;
        break;
      case 'content_block_start': {
        const type = e.content_block?.type;
        const kind = type === 'text' ? 'text' : type === 'thinking' ? 'thinking' : null;
        active.draft = kind ? { key: `${active.messageId}:${e.index}`, kind, text: '' } : null;
        // Thinking may come with no text at all; say it started, so the UI can show it.
        if (kind === 'thinking') this.transient(active, 'thinking', active.draft!.key, 0, '');
        break;
      }
      case 'content_block_delta': {
        const draft = active.draft;
        const delta = e.delta;
        const text = delta?.type === 'text_delta' ? delta.text : delta?.type === 'thinking_delta' ? delta.thinking : null;
        if (!draft || typeof text !== 'string' || !text) break;
        const offset = draft.text.length;
        draft.text += text;
        this.transient(active, draft.kind === 'text' ? 'text_delta' : 'thinking', draft.key, offset, text);
        break;
      }
    }
  }

  /**
   * A run on another machine: reach it (failing the run at once if it's offline) and find Claude
   * Code there. A chat that last ran elsewhere brings its session along; if that can't be done, the
   * agent starts afresh, and the chat says so.
   */
  private async prepareMachine(active: ActiveRun, run: Run): Promise<void> {
    const say = (text: string) => this.emit(active, 'machine_status', { text });
    if (active.machine !== LOCAL) {
      active.remote = await prepareLaunch(active.machine, active.project.path);
      const machine = active.machine;
      active.input.remote = { home: active.remote.home, send: (files) => sendFiles(machine, files) };
    }
    if (active.sessionFrom !== undefined && run.resumed_from) {
      say(`Bringing the conversation over from ${machineName(active.sessionFrom)}`);
      try {
        await moveSession(run.resumed_from, active.sessionFrom, active.machine, active.project.path);
      } catch (e) {
        active.sessionLost = true;
        say(`${e instanceof Error ? e.message : String(e)} The agent starts afresh: it has none of the chat above.`);
      }
    }
  }

  private async execute(active: ActiveRun, project: Project, run: Run): Promise<void> {
    this.emit(active, 'prompt', {
      prompt: run.prompt,
      profile: run.profile,
      model: run.model,
      effort: run.effort,
      resumedFrom: run.resumed_from,
      voice: active.voice || undefined,
      images: active.images,
      compact: active.compactRun || undefined,
      // Started by a message from another chat's agent: shown as that, not as yours.
      agent: active.agentMessage && { id: active.agentMessage.id, from: active.agentMessage.from, fromChat: active.agentMessage.fromChat, replyTo: active.agentMessage.replyTo },
      // Where it runs: the chat notes when that changes.
      machine: active.machine === LOCAL ? undefined : active.machine,
      machineName: machineName(active.machine),
    });
    let finalStatus: RunStatus = 'done';
    try {
      await this.prepareMachine(active, run);
      if (active.compactRun) this.sendCompact(active, 'manual');
      else {
        // Ahead of the words: its sends that failed since it last ran, and any note (a task).
        const notice = this.inbox?.notices(active.chatId);
        const said = active.agentMessage ? forAgentMessage(active.agentMessage) : forAgent(run.prompt, active.voice);
        active.input.push(randomUUID(), [notice, active.note, said].filter(Boolean).join('\n\n'), active.images);
      }
      active.query = this.startAgent(active.input, this.buildOptions(active, project, run));
      for await (const message of active.query) {
        this.handleMessage(active, run, message);
        if (message.type === 'result') await this.afterTurn(active, message);
      }
      finalStatus = active.stopping ? 'stopped' : run.status === 'error' ? 'error' : 'done';
    } catch (err) {
      if (active.stopping) {
        finalStatus = 'stopped';
      } else {
        finalStatus = 'error';
        let message = err instanceof Error ? err.message : String(err);
        // ssh's own exit code: the machine went away, not Claude Code.
        if (active.remote && /exited with code 255\b/.test(message)) {
          message = `Lost the connection to ${active.remote.machine.name}. Reply to carry on, or pick another machine.`;
        }
        db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(message, run.id);
        this.emit(active, 'error', { message });
      }
    } finally {
      this.finish(active, finalStatus);
    }
  }

  /** Records a run's end, once: its status, carried-over messages, and the end event. */
  private finish(active: ActiveRun, status: RunStatus): void {
    if (active.finished) return;
    active.finished = true;
    if (active.moved && status === 'stopped') status = 'done';
    clearInterval(active.tailTimer);
    active.input.close();
    if (active.remote) void pullPlots(active.machine).catch(() => {});
    this.active.delete(active.id);
    if (!active.interrupted) {
      db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run(status, Date.now(), active.id);
      this.emit(active, 'status', { status });
      this.carryOver(active);
    }
    this.emit(active, 'end', {});
    active.listeners.clear();
    const error = (db.prepare('SELECT error FROM runs WHERE id = ?').get(active.id) as { error: string | null } | undefined)?.error ?? null;
    this.inbox?.runEnded({
      chatId: active.chatId,
      runId: active.id,
      status: active.interrupted ? 'interrupted' : status,
      error,
      agentMessage: active.agentMessage?.id ?? null,
    });
  }

  /**
   * The run's Claude Code process exited. Normally the SDK ends the run straight after; if it's
   * still open once the grace period is up, end it here, so it doesn't hold up restarts forever.
   */
  private processGone(active: ActiveRun, exit: number | string, stderr: string): void {
    setTimeout(() => {
      if (active.finished || this.active.get(active.id) !== active) return;
      const detail = stderr.trim().split('\n').pop();
      console.error(`Run ${active.id}: Claude Code exited (${exit}) but the run stayed open; closing it.${detail ? ` ${detail}` : ''}`);
      active.abort.abort();
      for (const pending of active.approvals.values()) pending.resolve({ decision: 'deny', message: 'The agent stopped' });
      // Its reply was in and it was only waiting on background work: that's done, not failed.
      if (active.stopping || active.idleSince !== undefined) return this.finish(active, active.stopping ? 'stopped' : 'done');
      const message = active.remote && exit === 255
        ? `Lost the connection to ${active.remote.machine.name}, so the run was closed. Reply to carry on, or pick another machine.`
        : `The agent’s process ended (${exit}) without finishing the run, so it was closed. Reply to carry on.`;
      db.prepare('UPDATE runs SET error = COALESCE(error, ?) WHERE id = ?').run(message, active.id);
      this.emit(active, 'error', { message });
      this.finish(active, 'error');
    }, ORPHAN_GRACE_MS).unref();
  }

  /**
   * Messages the run never handed to the agent (it ended first, was stopped, or they came in as
   * it finished) start the chat's next run: the first as its prompt, the rest queued in it.
   */
  private carryOver(ended: ActiveRun): void {
    const left = [...ended.queued.splice(0), ...ended.late.splice(0)];
    if (!left.length) return;
    try {
      const [first, ...rest] = left;
      const next = this.start(ended.project, first.text, { chatId: ended.chatId, ...first.opts });
      this.emit(ended, 'user_message_moved', { eventId: first.eventId, runId: next.id });
      for (const message of rest) {
        this.postMessage(ended.project, ended.chatId, message.text, message.opts);
        this.emit(ended, 'user_message_moved', { eventId: message.eventId, runId: next.id });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit(ended, 'error', { message: `Your queued message couldn't start a new run: ${reason}` });
    }
  }
}
