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
  /** The name you gave it; null when it goes by its first message. */
  title: string | null;
  runs: (Run & { active: boolean })[];
  context: ContextReading | null;
  /** The chat compacts when the agent finishes with its context at least this full; 0 is off. */
  autoCompactPercent: number;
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
  /** The running server's build. */
  build: string;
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
