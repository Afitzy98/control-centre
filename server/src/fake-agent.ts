import { randomUUID } from 'node:crypto';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentQuery, StartAgent } from './agent.js';

// A scripted stand-in for the SDK, enabled with FAKE_AGENT=1. It explores, edits a file, then
// asks to run a command (unless the run has full access) — enough to exercise the UI. Like the
// real CLI it reads its prompt as a stream: messages that arrive at a tool boundary are mentioned
// in the same turn, and ones that arrive after a turn start another. FAKE_AGENT_STEP_MS sets the
// pace (default 900ms a step).

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;
const textOf = (m: SDKUserMessage) =>
  typeof m.message.content === 'string'
    ? m.message.content
    : m.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');

export const fakeAgent: StartAgent = (input: AsyncIterable<SDKUserMessage>, options: Options): AgentQuery => {
  const sessionId = options.resume ?? randomUUID();
  const cwd = options.cwd ?? '.';
  const stepMs = Number(process.env.FAKE_AGENT_STEP_MS ?? 900);
  const signal = options.abortController?.signal ?? new AbortController().signal;
  let interrupted = false;

  // Read the input in the background, as the CLI does.
  const inbox: string[] = [];
  let inputDone = false;
  let wake: (() => void) | undefined;
  void (async () => {
    for await (const m of input) {
      inbox.push(textOf(m));
      wake?.();
    }
    inputDone = true;
    wake?.();
  })();
  const nextPrompt = async (): Promise<string | null> => {
    while (!inbox.length && !inputDone && !interrupted) await new Promise<void>((r) => (wake = r));
    // Like the CLI, take a moment to shut down once the input has ended.
    if (!inbox.length && inputDone) await sleep(400);
    return inbox.shift() ?? null;
  };

  const assistant = (content: unknown[]) =>
    msg({ type: 'assistant', parent_tool_use_id: null, session_id: sessionId, message: { content } });
  const toolResult = (id: string, content: string, isError = false) =>
    msg({ type: 'user', parent_tool_use_id: null, session_id: sessionId, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });

  /** After a tool: run the PostToolUse hooks, then take whatever messages they let in. */
  async function boundary(toolUseId: string): Promise<string[]> {
    for (const matcher of options.hooks?.PostToolUse ?? []) {
      for (const hook of matcher.hooks) await hook({ hook_event_name: 'PostToolUse' } as never, toolUseId, { signal });
    }
    await sleep(20);
    return inbox.splice(0);
  }

  const heard: string[] = [];
  async function* tool(name: string, input: Record<string, unknown>, output: string): AsyncGenerator<SDKMessage> {
    const id = randomUUID();
    yield assistant([{ type: 'tool_use', id, name, input }]);
    await sleep(stepMs);
    yield toolResult(id, output);
    for (const text of await boundary(id)) {
      heard.push(text);
      yield assistant([{ type: 'text', text: `Noted, you said: “${text}”. I'll take that into account as I go.` }]);
    }
  }

  async function* firstTurn(prompt: string): AsyncGenerator<SDKMessage, string> {
    yield assistant([{ type: 'text', text: `I'll look at how the project is laid out first, then make the change for: **${prompt.slice(0, 60)}**.` }]);
    yield* tool('Glob', { pattern: 'src/**/*.ts' }, 'src/index.ts\nsrc/config.ts\nsrc/routes/health.ts');
    yield* tool('Read', { file_path: `${cwd}/src/config.ts` }, 'export const config = { port: 3000 };');
    yield* tool('Grep', { pattern: 'PORT', path: `${cwd}/src` }, 'src/index.ts:4: const port = process.env.PORT');
    yield* tool(
      'Edit',
      { file_path: `${cwd}/src/config.ts`, old_string: 'export const config = { port: 3000 };', new_string: 'export const config = {\n  port: Number(process.env.PORT ?? 3000),\n};' },
      'The file has been updated.',
    );

    const bashId = randomUUID();
    const bashInput = { command: 'npm test -- --run', description: 'Run the test suite' };
    yield assistant([{ type: 'tool_use', id: bashId, name: 'Bash', input: bashInput }]);
    let allowed = options.permissionMode === 'bypassPermissions';
    if (!allowed && options.permissionMode !== 'dontAsk' && options.canUseTool) {
      const decision = await options.canUseTool('Bash', bashInput, {
        signal,
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' }],
        toolUseID: bashId,
      } as never);
      allowed = decision?.behavior === 'allow';
    }
    if (interrupted) return '';
    await sleep(stepMs);
    yield toolResult(bashId, allowed ? ' ✓ src/config.test.ts (3)\n ✓ src/routes/health.test.ts (2)\n\n Tests  5 passed (5)' : 'Permission denied by user', !allowed);
    for (const text of await boundary(bashId)) heard.push(text);

    const also = heard.length ? `\n\nYou also said: ${heard.map((t) => `“${t}”`).join(', ')}. Noted.` : '';
    const summary = allowed
      ? `Done. The port now comes from \`PORT\` with 3000 as the fallback.\n\n- Changed \`src/config.ts\`\n- All 5 tests pass${also}`
      : `I changed \`src/config.ts\` but skipped the tests because you denied the command.${also}`;
    yield assistant([{ type: 'text', text: summary }]);
    return summary;
  }

  async function* laterTurn(prompt: string): AsyncGenerator<SDKMessage, string> {
    yield assistant([{ type: 'text', text: `Picking up your message: **${prompt.slice(0, 80)}**` }]);
    yield* tool('Read', { file_path: `${cwd}/README.md` }, '# Project\n\nRun it with `npm start`.');
    const summary = `Done. I checked the README for “${prompt.slice(0, 60)}”; nothing else needed changing.`;
    yield assistant([{ type: 'text', text: summary }]);
    return summary;
  }

  async function* run(): AsyncGenerator<SDKMessage> {
    const started = Date.now();
    const hours = (h: number) => Math.round(Date.now() / 1000 + h * 3600);
    let prompt = await nextPrompt();
    let turn = 0;
    while (prompt !== null && !interrupted) {
      turn++;
      yield msg({ type: 'system', subtype: 'init', session_id: sessionId, model: options.model ?? 'claude-opus-5-5[1m]', cwd, permissionMode: options.permissionMode, tools: ['Read', 'Bash'] });
      if (turn === 1) {
        yield msg({ type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: hours(3), unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: hours(3) }, seven_day: { utilization: 0.18, resetsAt: hours(80) } } } });
      }
      await sleep(300);
      const summary = yield* turn === 1 ? firstTurn(prompt) : laterTurn(prompt);
      if (interrupted) return;
      yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: summary, total_cost_usd: 0.0412 * turn, duration_ms: Date.now() - started, num_turns: 6 * turn });
      prompt = await nextPrompt();
    }
  }

  const gen = run();
  return {
    [Symbol.asyncIterator]: () => gen,
    async interrupt() {
      interrupted = true;
      wake?.();
      void gen.return(undefined);
    },
  };
};
