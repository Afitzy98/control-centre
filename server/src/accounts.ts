import './config.js';

/**
 * Claude Code logins the agents can run on. The default is the Mac's own (`claude /login`, or
 * ANTHROPIC_API_KEY); each `<NAME>_CLAUDE_CODE_OAUTH_TOKEN` in .env (a token from
 * `claude setup-token`) adds another, called by its name. A project picks one (`projects.account`,
 * '' for the default), and its runs get that token as CLAUDE_CODE_OAUTH_TOKEN, which Claude Code
 * prefers to its own login. Sessions live in the same ~/.claude either way, so a chat can resume
 * whichever account its project is on now.
 */

export interface Account {
  /** '' for the Mac's own login. */
  id: string;
  label: string;
}

const SUFFIX = '_CLAUDE_CODE_OAUTH_TOKEN';
const tokens = new Map<string, string>();

for (const [key, value] of Object.entries(process.env)) {
  if (!key.endsWith(SUFFIX) || key === `CLAUDE${SUFFIX}`) continue;
  const id = key.slice(0, -SUFFIX.length).toLowerCase();
  if (value?.trim() && /^[a-z0-9_]+$/.test(id)) tokens.set(id, value.trim());
  // Agents inherit the server's environment: none of them should see another account's token.
  delete process.env[key];
}

const title = (id: string) => id.charAt(0).toUpperCase() + id.slice(1).replace(/_/g, ' ');

/** The default first, then the token accounts by name. */
export const ACCOUNTS: Account[] = [
  { id: '', label: process.env.DEFAULT_ACCOUNT_LABEL?.trim() || 'Personal' },
  ...[...tokens.keys()].sort().map((id) => ({ id, label: title(id) })),
];

export const isAccount = (id: string) => id === '' || tokens.has(id);

/** The environment for Claude Code on this account. An unknown account falls back to the default. */
export function accountEnv(id: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const token = tokens.get(id);
  if (!token) return { ...env };
  // An API key would win over the token.
  const { ANTHROPIC_API_KEY: _, ...rest } = env;
  return { ...rest, CLAUDE_CODE_OAUTH_TOKEN: token };
}
