import { randomUUID } from 'node:crypto';
import type { EffortLevel, Options, PermissionResult, PermissionUpdate, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentQuery, StartAgent } from './agent.js';
import { config } from './config.js';
import { db } from './db.js';
import { ValidationError, type Profile, type Project } from './projects.js';
import { recordRateLimit } from './usage.js';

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
  status: RunStatus;
  result: string | null;
  error: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  num_turns: number | null;
  created_at: number;
  finished_at: number | null;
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
}

export type ApprovalDecision = 'allow' | 'allow_session' | 'deny';

interface PendingApproval {
  resolve: (decision: { decision: ApprovalDecision; message?: string }) => void;
}

interface ActiveRun {
  id: string;
  chatId: string;
  seq: number;
  query?: AgentQuery;
  abort: AbortController;
  stopping: boolean;
  listeners: Set<(event: RunEvent) => void>;
  approvals: Map<string, PendingApproval>;
}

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
  'Finish every task with a short plain summary: what you did, which files changed, and anything left for the user to decide.',
].join(' ');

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

  /** Every event in a chat after the given event id, in the order they happened. */
  chatEvents(chatId: string, afterId = 0): ChatEvent[] {
    const rows = db
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM events JOIN runs ON runs.id = events.run_id
         WHERE runs.chat_id = ? AND events.rowid > ? ORDER BY events.rowid`,
      )
      .all(chatId, afterId) as unknown as EventRow[];
    return rows.map((r) => ({ ...toEvent(r), runId: r.run_id }));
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
           (SELECT prompt FROM runs WHERE chat_id = c.chat_id ORDER BY created_at LIMIT 1) AS title,
           (SELECT status FROM runs WHERE chat_id = c.chat_id ORDER BY created_at DESC LIMIT 1) AS status,
           (SELECT COALESCE(result, error) FROM runs WHERE chat_id = c.chat_id AND COALESCE(result, error) IS NOT NULL
            ORDER BY created_at DESC LIMIT 1) AS last_output
         FROM c ORDER BY c.updated_at DESC`,
      )
      .all(projectId, limit) as unknown as (Omit<ChatSummary, 'preview'> & { last_output: string | null })[];
    return rows.map(({ last_output, ...chat }) => ({ ...chat, preview: firstLine(last_output) }));
  }

  get activeCount(): number {
    return this.active.size;
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  isChatActive(chatId: string): boolean {
    return [...this.active.values()].some((run) => run.chatId === chatId);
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
    opts: { chatId?: string; profile?: Profile; model?: string | null; effort?: EffortLevel | null } = {},
  ): Run {
    if (!prompt.trim()) throw new ValidationError('Prompt is empty');

    let resumeFrom: string | null = null;
    let last: Run | undefined;
    if (opts.chatId) {
      const chatRuns = this.chatRuns(opts.chatId);
      if (!chatRuns.length) throw new ValidationError('Chat not found');
      if (chatRuns[0].project_id !== project.id) throw new ValidationError('That chat belongs to another project');
      if (this.isChatActive(opts.chatId)) throw new ValidationError('The agent is still working in this chat');
      last = chatRuns[chatRuns.length - 1];
      resumeFrom = chatRuns.findLast((r) => r.session_id)?.session_id ?? null;
    }
    if (this.active.size >= config.maxConcurrentRuns) {
      throw new ValidationError(`Already running ${this.active.size} agents (limit ${config.maxConcurrentRuns})`);
    }

    const now = Date.now();
    const id = randomUUID();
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
      status: 'running',
      result: null,
      error: null,
      cost_usd: null,
      duration_ms: null,
      num_turns: null,
      created_at: now,
      finished_at: null,
    };
    db.prepare(
      `INSERT INTO runs (id, project_id, chat_id, resumed_from, prompt, profile, model, effort, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(run.id, run.project_id, run.chat_id, run.resumed_from, run.prompt, run.profile, run.model, run.effort, run.status, now);

    const active: ActiveRun = {
      id: run.id,
      chatId: run.chat_id,
      seq: 0,
      abort: new AbortController(),
      stopping: false,
      listeners: new Set(),
      approvals: new Map(),
    };
    this.active.set(run.id, active);

    void this.execute(active, project, run);
    return run;
  }

  resolveApproval(runId: string, approvalId: string, decision: ApprovalDecision, message?: string): boolean {
    const pending = this.active.get(runId)?.approvals.get(approvalId);
    if (!pending) return false;
    pending.resolve({ decision, message });
    return true;
  }

  async stop(runId: string): Promise<boolean> {
    const run = this.active.get(runId);
    if (!run) return false;
    run.stopping = true;
    for (const pending of run.approvals.values()) pending.resolve({ decision: 'deny', message: 'Run stopped' });
    try {
      await run.query?.interrupt();
    } catch {
      // fall through to abort
    }
    setTimeout(() => run.abort.abort(), 3000).unref();
    return true;
  }

  // ---------------------------------------------------------------------------

  private emit(run: ActiveRun, type: string, data: Record<string, unknown>): void {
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
  }

  private setStatus(run: ActiveRun, status: RunStatus): void {
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id);
    this.emit(run, 'status', { status });
  }

  private buildOptions(active: ActiveRun, project: Project, run: Run): Options {
    const options: Options = {
      cwd: project.path,
      abortController: active.abort,
      settingSources: ['user', 'project', 'local'], // loads CLAUDE.md and your Claude Code settings
      systemPrompt: { type: 'preset', preset: 'claude_code', append: SYSTEM_APPEND },
      env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'control-centre/0.1' },
      canUseTool: (toolName, input, { signal, suggestions }) =>
        this.requestApproval(active, toolName, input, signal, suggestions),
    };
    if (run.model) options.model = run.model;
    if (run.effort) options.effort = run.effort;
    if (run.resumed_from) options.resume = run.resumed_from;
    if (config.maxBudgetUsd !== undefined) options.maxBudgetUsd = config.maxBudgetUsd;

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
    return options;
  }

  private requestApproval(
    run: ActiveRun,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    suggestions?: PermissionUpdate[],
  ): Promise<PermissionResult> {
    const approvalId = randomUUID();
    this.emit(run, 'approval', { approvalId, toolName, input: truncate(input) });
    this.setStatus(run, 'waiting');

    return new Promise<PermissionResult>((resolve) => {
      const finish = ({ decision, message }: { decision: ApprovalDecision; message?: string }) => {
        if (!run.approvals.delete(approvalId)) return;
        this.emit(run, 'approval_resolved', { approvalId, decision });
        if (!run.stopping && run.approvals.size === 0) this.setStatus(run, 'running');

        if (decision === 'deny') {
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
        }
        break;

      case 'assistant': {
        if (m.parent_tool_use_id) break; // subagent internals — the Agent tool call itself is shown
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
            this.emit(active, 'tool_result', {
              toolUseId: block.tool_use_id,
              isError: Boolean(block.is_error),
              output: truncate(toolResultText(block.content), 3000),
            });
          }
        }
        break;
      }

      case 'rate_limit_event':
        recordRateLimit(m.rate_limit_info);
        break;

      case 'result': {
        const isError = Boolean(m.is_error) || m.subtype !== 'success';
        const resultText: string | null = typeof m.result === 'string' ? m.result : null;
        const errorText: string | null = isError
          ? (Array.isArray(m.errors) && m.errors.length ? m.errors.join('\n') : null) ?? resultText ?? m.subtype
          : null;
        db.prepare(
          `UPDATE runs SET session_id = COALESCE(?, session_id), result = ?, error = ?, cost_usd = ?,
           duration_ms = ?, num_turns = ? WHERE id = ?`,
        ).run(m.session_id ?? null, resultText, errorText, m.total_cost_usd ?? null, m.duration_ms ?? null, m.num_turns ?? null, run.id);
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

  private async execute(active: ActiveRun, project: Project, run: Run): Promise<void> {
    this.emit(active, 'prompt', {
      prompt: run.prompt,
      profile: run.profile,
      model: run.model,
      effort: run.effort,
      resumedFrom: run.resumed_from,
    });
    let finalStatus: RunStatus = 'done';
    try {
      active.query = this.startAgent(run.prompt, this.buildOptions(active, project, run));
      for await (const message of active.query) {
        this.handleMessage(active, run, message);
      }
      finalStatus = active.stopping ? 'stopped' : run.status === 'error' ? 'error' : 'done';
    } catch (err) {
      if (active.stopping) {
        finalStatus = 'stopped';
      } else {
        finalStatus = 'error';
        const message = err instanceof Error ? err.message : String(err);
        db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(message, run.id);
        this.emit(active, 'error', { message });
      }
    } finally {
      db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run(finalStatus, Date.now(), run.id);
      this.emit(active, 'status', { status: finalStatus });
      this.emit(active, 'end', {});
      this.active.delete(run.id);
      active.listeners.clear();
    }
  }
}
