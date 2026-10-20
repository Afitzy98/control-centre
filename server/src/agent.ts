import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/** The subset of the SDK's Query object the run manager relies on. */
export interface AgentQuery extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
}

export type StartAgent = (prompt: string, options: Options) => AgentQuery;

const realAgent: StartAgent = (prompt, options) => query({ prompt, options });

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
