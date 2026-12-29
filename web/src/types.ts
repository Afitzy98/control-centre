import type { Effort } from './models';

export type Profile = 'auto' | 'full' | 'edits' | 'ask' | 'readonly';
export type RunStatus = 'running' | 'waiting' | 'done' | 'error' | 'stopped' | 'interrupted';

export interface ProjectStatus {
  exists: boolean;
  aiReady: boolean;
  git: { branch: string; changes: number } | null;
}

export interface Run {
  id: string;
  project_id: string;
  chat_id: string;
  project_name?: string;
  project_path?: string;
  /** In run lists: the name you gave its chat, if any. */
  chat_title?: string | null;
  session_id: string | null;
  resumed_from: string | null;
  prompt: string;
  profile: Profile;
  model: string | null;
  effort: Effort | null;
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
  active?: boolean;
  /** The machine it ran on: null for this computer. */
  machine: string | null;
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

export interface Project {
  id: string;
  name: string;
  path: string;
  description: string;
  profile: Profile;
  model: string | null;
  /** Path to its logo; '' for none, null when none was found. */
  icon: string | null;
  /** The Claude Code login its runs use: '' for the Mac's own. */
  account: string;
  created_at: number;
  updated_at: number;
  general: boolean;
  status?: ProjectStatus;
  /** In the project list: the most recently active chat and whether a run is live. */
  latestChat?: ChatSummary | null;
  live?: 'running' | 'waiting' | null;
  /** In the project list: runs in its chats that finished since you last opened them. */
  unread?: number;
  /** On the project page. */
  chats?: ChatSummary[];
}

/** How full a chat's context window is, as its latest turn left it. */
export interface ContextReading {
  tokens: number;
  max: number;
  percent: number;
}

export interface Chat {
  id: string;
  project_id: string;
  project_name: string;
  project_path?: string;
  /** The Claude Code login its project runs on. */
  account: string;
  /** The name you gave it; null when it goes by its first message. */
  title: string | null;
  runs: (Run & { active: boolean })[];
  context: ContextReading | null;
  /** The chat compacts when the agent finishes with its context at least this full; 0 is off. */
  autoCompactPercent: number;
  /** The task it was started from. */
  task: { projectId: string; ref: string } | null;
  /** Its address for other chats' agents, and what's going on between them. */
  messaging: ChatMessaging;
  /** Where it last ran, so where its next run goes unless the composer picks another ('local' for this computer). */
  machine: string;
}

/** A chat as messaging names it. */
export interface ChatRef {
  chatId: string;
  /** Like my-app/fix-login. */
  address: string;
  title: string;
  project: string;
  /** Deleted: the address is the one it had. */
  deleted?: boolean;
}

export interface ChatMessaging {
  address: string;
  /** Takes messages from chats in its project, and from chats in other projects. */
  acceptProject: boolean;
  acceptOther: boolean;
  /** Chats it has used up its turns with: they wait for you. */
  paused: ChatRef[];
  /** Messages from other chats waiting for it. */
  queued: number;
  /** Turns other chats' agents started here, and what they cost. */
  agentTurns: number;
  costUsd: number;
  tokens: number;
  /** All agent messaging is paused. */
  globalPaused: boolean;
}

export type AgentMessageStatus = 'queued' | 'delivered' | 'failed';

/** A message between two chats' agents. */
export interface AgentMessage {
  id: string;
  fromChat: string;
  fromAddress: string;
  toChat: string;
  toAddress: string;
  body: string;
  replyTo: string | null;
  createdAt: number;
  status: AgentMessageStatus;
  error: string | null;
  startedTurn: boolean;
  deliveredRun: string | null;
  costUsd: number | null;
  tokens: number | null;
}

/** Two chats that have messaged each other. */
export interface AgentThread {
  a: ChatRef;
  b: ChatRef;
  count: number;
  queued: number;
  lastAt: number;
  last: { from: string; body: string } | null;
  paused: boolean;
  turns: number;
  costUsd: number;
  tokens: number;
}

export interface DiscoveredFolder {
  name: string;
  path: string;
  root: string;
  aiReady: boolean;
  isGit: boolean;
  added: boolean;
}

export interface Meta {
  profiles: Profile[];
  projectRoots: string[];
  maxConcurrentRuns: number;
  auth: 'api-key' | 'claude-login';
  /** Claude Code logins a project can run on, the Mac's own ('') first. */
  accounts: { id: string; label: string }[];
  /** The running server's build. */
  build: string;
  /** What to call the computer it runs on: Mac, PC or computer. */
  machine: string;
  /** A deploy waiting to restart the server onto its build, once these runs finish. */
  update: { waitingFor: LiveRun[] } | null;
}

export interface LiveRun {
  runId: string;
  chatId: string;
  project: string;
  title: string;
  /** Finished its turn, waiting on background work it will be woken for. */
  background: boolean;
  since: number;
}

export interface RunEvent {
  id: number;
  seq: number;
  type: string;
  data: any;
  at: number;
}

export interface ChatEvent extends RunEvent {
  runId: string;
}

export type TaskState = 'open' | 'closed';

/** Pending work in a project: an issue in its GitHub repo, or kept here when it has none. */
export interface Task {
  projectId: string;
  /** The issue number, or "l" and the local id. */
  ref: string;
  source: 'github' | 'local';
  number: number | null;
  repo: string | null;
  title: string;
  body: string;
  state: TaskState;
  labels: string[];
  url: string | null;
  author: string | null;
  comments: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  /** Chats started from it, newest first. */
  chats: { id: string; status: RunStatus }[];
}

export interface TaskComment {
  author: string | null;
  body: string;
  createdAt: number;
  url: string | null;
}

export interface TaskList {
  tasks: Task[];
  /** Where each project's tasks come from: its GitHub repo, or here (null), and why they couldn't be read. */
  sources: { projectId: string; repo: string | null; error?: string }[];
}

/** A computer agents can run on: this one (id 'local', always first), or another reached over SSH (MACHINES in .env). */
export interface Machine {
  id: string;
  name: string;
  /** What ssh connects to, like me@laptop; null for this computer. */
  ssh: string | null;
  local: boolean;
  /** Answered over SSH at its latest check (every 30 s at most); this computer always is. */
  online: boolean;
  /** Why it didn't answer. */
  error?: string;
  /** Agents running on it now. */
  running: number;
}
