import { Bot, FilePen, FilePlus, FileText, FolderSearch, Globe, ListChecks, Search, Terminal, Wrench, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { api } from './api';
import { Markdown } from './components';
import type { RunEvent } from './types';
import { cost, describeTool, duration, shortPath } from './util';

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
}

export type Block =
  | { key: string; kind: 'init'; model?: string }
  | { key: string; kind: 'text'; text: string }
  | { key: string; kind: 'tools'; tools: ToolItem[] }
  | { key: string; kind: 'result'; data: any }
  | { key: string; kind: 'error'; message: string };

export interface Approval {
  approvalId: string;
  toolName: string;
  input: any;
}

export function buildTranscript(events: RunEvent[]) {
  const blocks: Block[] = [];
  const tools = new Map<string, ToolItem>();
  const byApproval = new Map<string, ToolItem>();
  const approvals = new Map<string, Approval>();
  const resolved = new Set<string>();
  let lastTool: ToolItem | undefined;

  for (const e of events) {
    const d = e.data;
    switch (e.type) {
      case 'init':
        blocks.push({ key: `i${e.seq}`, kind: 'init', model: d.model });
        break;
      case 'text':
        blocks.push({ key: `t${e.seq}`, kind: 'text', text: d.text });
        break;
      case 'tool_use': {
        const item: ToolItem = { key: `u${e.seq}`, id: d.id, name: d.name, input: d.input };
        tools.set(d.id, item);
        lastTool = item;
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
        }
        break;
      }
      case 'approval':
        approvals.set(d.approvalId, { approvalId: d.approvalId, toolName: d.toolName, input: d.input });
        if (lastTool && lastTool.name === d.toolName && lastTool.output === undefined) {
          lastTool.approvalId = d.approvalId;
          byApproval.set(d.approvalId, lastTool);
        }
        break;
      case 'approval_resolved': {
        resolved.add(d.approvalId);
        const item = byApproval.get(d.approvalId);
        if (item) item.decision = d.decision;
        break;
      }
      case 'result': {
        const lastText = [...blocks].reverse().find((b) => b.kind === 'text') as { text: string } | undefined;
        const showText = !d.isError && d.result && d.result.trim() !== lastText?.text.trim();
        blocks.push({ key: `r${e.seq}`, kind: 'result', data: { ...d, showText } });
        break;
      }
      case 'error':
        blocks.push({ key: `e${e.seq}`, kind: 'error', message: d.message });
        break;
    }
  }

  const pendingApprovals = [...approvals.values()].filter((a) => !resolved.has(a.approvalId));
  return { blocks, pendingApprovals };
}

const TOOL_ICON: Record<string, LucideIcon> = {
  Read: FileText,
  Write: FilePlus,
  Edit: FilePen,
  MultiEdit: FilePen,
  NotebookEdit: FilePen,
  Bash: Terminal,
  Grep: Search,
  Glob: FolderSearch,
  WebSearch: Globe,
  WebFetch: Globe,
  Agent: Bot,
  Task: Bot,
  TodoWrite: ListChecks,
};

const DECISION_LABEL: Record<string, string> = {
  allow: 'You allowed this',
  allow_session: 'You allowed this for the session',
  deny: 'You denied this',
};

export function BlockView({ block, base }: { block: Block; base?: string }) {
  switch (block.kind) {
    case 'init':
      return null;
    case 'text':
      return <Markdown text={block.text} />;
    case 'tools':
      return <Activity tools={block.tools} base={base} />;
    case 'result': {
      const d = block.data;
      const stats = [duration(d.durationMs), cost(d.costUsd), d.numTurns ? `${d.numTurns} turns` : ''].filter(Boolean);
      return (
        <div className={`summary ${d.isError ? 'failed' : ''}`}>
          <p className="summary-label">{d.isError ? 'Failed' : 'Finished'}</p>
          {d.isError ? <p className="prewrap">{d.error ?? 'The run failed.'}</p> : null}
          {d.showText && <Markdown text={d.result} />}
          {stats.length > 0 && (
            <p className="summary-stats">
              {stats.map((s) => (
                <span key={s}>{s}</span>
              ))}
            </p>
          )}
        </div>
      );
    }
    case 'error':
      return (
        <div className="summary failed">
          <p className="summary-label">Error</p>
          <p className="prewrap">{block.message}</p>
        </div>
      );
  }
}

const COLLAPSE_AFTER = 4;

export function Activity({ tools, base }: { tools: ToolItem[]; base?: string }) {
  const [expanded, setExpanded] = useState(false);
  const hidden = tools.length > COLLAPSE_AFTER + 1 && !expanded ? tools.length - COLLAPSE_AFTER : 0;
  // When collapsed, keep the latest calls visible: that's what you want while it works.
  const shown = hidden ? tools.slice(-COLLAPSE_AFTER) : tools;
  return (
    <div className="activity">
      {hidden > 0 && (
        <button className="activity-more" onClick={() => setExpanded(true)}>
          {hidden} earlier {hidden === 1 ? 'step' : 'steps'}
        </button>
      )}
      {shown.map((t) => (
        <ToolRow key={t.key} tool={t} base={base} />
      ))}
    </div>
  );
}

export function ToolRow({ tool, base }: { tool: ToolItem; base?: string }) {
  const Icon = TOOL_ICON[tool.name] ?? Wrench;
  const { verb, target } = describeTool(tool.name, tool.input, base);
  const pending = tool.output === undefined;
  return (
    <details className={`tool ${tool.isError ? 'failed' : ''} ${pending ? 'pending' : ''}`}>
      <summary>
        <Icon size={16} className="tool-icon" aria-hidden />
        <span className="tool-verb">{verb}</span>
        {target && <code className="tool-target">{target}</code>}
      </summary>
      <div className="tool-detail">
        <ToolDetail name={tool.name} input={tool.input} base={base} />
        {tool.decision && <p className="muted small">{DECISION_LABEL[tool.decision]}</p>}
        {tool.output !== undefined && <pre className={`out ${tool.isError ? 'failed' : ''}`}>{tool.output || '(no output)'}</pre>}
      </div>
    </details>
  );
}

/** The part of a tool call you need to judge it: the command, the diff, the file. */
export function ToolDetail({ name, input, base }: { name: string; input: any; base?: string }) {
  if (!input) return null;
  if (name === 'Bash') {
    return (
      <>
        {input.description && <p className="detail-caption">{input.description}</p>}
        <pre className="code">{input.command}</pre>
      </>
    );
  }
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits: { old_string: string; new_string: string }[] = name === 'Edit' ? [input] : input.edits ?? [];
    return (
      <>
        <p className="detail-caption">{shortPath(input.file_path ?? '', base)}</p>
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
        <p className="detail-caption">New file {shortPath(input.file_path ?? '', base)}</p>
        <pre className="code">{input.content}</pre>
      </>
    );
  }
  return <pre className="code">{JSON.stringify(input, null, 2)}</pre>;
}

export function ApprovalSheet({ runId, approval, base, pendingCount }: { runId: string; approval: Approval; base?: string; pendingCount: number }) {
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
