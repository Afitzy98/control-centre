import { query, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/** The subset of the SDK's Query object the run manager relies on. */
export interface AgentQuery extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  /** How full the context window is. 'summary' answers from the last response, with no token-count calls. */
  getContextUsage?(opts?: { detail?: 'summary' | 'full' }): Promise<{ totalTokens: number; maxTokens: number; percentage: number }>;
}

/** Runs take their prompt as a stream, so messages sent while the agent works can join the run. */
export type StartAgent = (input: AsyncIterable<SDKUserMessage>, options: Options) => AgentQuery;

const realAgent: StartAgent = (input, options) => query({ prompt: input, options });

/**
 * FAKE_AGENT=1 swaps in a scripted agent that spends no tokens — useful when
 * working on the UI. It is never used unless that variable is set.
 */
export async function loadAgent(): Promise<StartAgent> {
  if (process.env.FAKE_AGENT === '1') {
    const { fakeAgent } = await import('./fake-agent.js');
    console.warn('FAKE_AGENT=1 — runs use the scripted fake agent, not Claude.');
    return fakeAgent;
  }
  return realAgent;
}
