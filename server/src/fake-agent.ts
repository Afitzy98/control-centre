import { randomUUID } from 'node:crypto';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentQuery, StartAgent } from './agent.js';

// A scripted stand-in for the SDK, enabled with FAKE_AGENT=1. It explores, edits a file,
// then asks to run a command (unless the run has full access) — enough to exercise the UI.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

export const fakeAgent: StartAgent = (prompt: string, options: Options): AgentQuery => {
  const sessionId = options.resume ?? randomUUID();
  const cwd = options.cwd ?? '.';
  let interrupted = false;

  const assistant = (content: unknown[]) =>
    msg({ type: 'assistant', parent_tool_use_id: null, session_id: sessionId, message: { content } });
  const result = (id: string, content: string, isError = false) =>
    msg({ type: 'user', parent_tool_use_id: null, session_id: sessionId, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });

  async function* run(): AsyncGenerator<SDKMessage> {
    const started = Date.now();
    yield msg({ type: 'system', subtype: 'init', session_id: sessionId, model: options.model ?? 'claude-opus-5-5[1m]', cwd, permissionMode: options.permissionMode, tools: ['Read', 'Bash'] });
    const hours = (h: number) => Math.round(Date.now() / 1000 + h * 3600);
    yield msg({ type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: hours(3), unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: hours(3) }, seven_day: { utilization: 0.18, resetsAt: hours(80) } } } });
    await sleep(300);
    yield assistant([{ type: 'text', text: `I'll look at how the project is laid out first, then make the change for: **${prompt.slice(0, 60)}**.` }]);

    const steps: [string, Record<string, unknown>, string][] = [
      ['Glob', { pattern: 'src/**/*.ts' }, 'src/index.ts\nsrc/config.ts\nsrc/routes/health.ts'],
      ['Read', { file_path: `${cwd}/src/config.ts` }, 'export const config = { port: 3000 };'],
      ['Grep', { pattern: 'PORT', path: `${cwd}/src` }, 'src/index.ts:4: const port = process.env.PORT'],
      ['Edit', { file_path: `${cwd}/src/config.ts`, old_string: 'export const config = { port: 3000 };', new_string: 'export const config = {\n  port: Number(process.env.PORT ?? 3000),\n};' }, 'The file has been updated.'],
    ];
    for (const [name, input, output] of steps) {
      const id = randomUUID();
      yield assistant([{ type: 'tool_use', id, name, input }]);
      await sleep(350);
      yield result(id, output);
    }

    const bashId = randomUUID();
    const bashInput = { command: 'npm test -- --run', description: 'Run the test suite' };
    yield assistant([{ type: 'tool_use', id: bashId, name: 'Bash', input: bashInput }]);

    let allowed = options.permissionMode === 'bypassPermissions';
    if (!allowed && options.permissionMode !== 'dontAsk' && options.canUseTool) {
      const decision = await options.canUseTool('Bash', bashInput, {
        signal: options.abortController?.signal ?? new AbortController().signal,
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' }],
        toolUseID: bashId,
      } as any);
      allowed = decision?.behavior === 'allow';
    }
    if (interrupted) return;
    await sleep(500);
    yield result(bashId, allowed ? ' ✓ src/config.test.ts (3)\n ✓ src/routes/health.test.ts (2)\n\n Tests  5 passed (5)' : 'Permission denied by user', !allowed);
    const summary = allowed
      ? 'Done. The port now comes from `PORT` with 3000 as the fallback.\n\n- Changed `src/config.ts`\n- All 5 tests pass'
      : 'I changed `src/config.ts` but skipped the tests because you denied the command.';
    yield assistant([{ type: 'text', text: summary }]);
    yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: summary, total_cost_usd: 0.0412, duration_ms: Date.now() - started, num_turns: 6 });
  }

  const gen = run();
  return {
    [Symbol.asyncIterator]: () => gen,
    async interrupt() {
      interrupted = true;
      void gen.return(undefined);
    },
  };
};
