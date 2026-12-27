import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentQuery, StartAgent } from './agent.js';
import { APP_ROOT } from './config.js';
import { runTools } from './messaging.js';

// A scripted stand-in for the SDK, enabled with FAKE_AGENT=1. It explores, edits a file, then
// asks to run a command (unless the run has full access) — enough to exercise the UI. Like the
// real CLI it reads its prompt as a stream: messages that arrive at a tool boundary are mentioned
// in the same turn, and ones that arrive after a turn start another. FAKE_AGENT_STEP_MS sets the
// pace (default 900ms a step). A prompt that mentions "background" leaves work running after its
// result, as Claude Code does with a background task, and wakes again when it finishes
// (FAKE_AGENT_BACKGROUND_MS, default 10 minutes). One that mentions "chart" gets a reply with a chart,
// a diagram and a picture by path, to try how they're drawn and opened. One that mentions "question" asks
// two (AskUserQuestion, one of them multi-select) and replies with the answers. Each turn fills a fifth of a 1M context window
// (FAKE_AGENT_CONTEXT_STEP), and /compact brings it back down, so compaction can be tried too.
// Messaging between chats: "message some/chat: hello" sends one, "list chats" lists them; a message
// from another agent is answered once with reply_to (a reply isn't answered), except that one
// saying "ping" is always answered with "ping", to try the loop guard.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;
const WINDOW = 1_000_000;
/** Context used per session, kept across runs as a resumed session keeps its history. */
const contextUsed = new Map<string, number>();
const flaggedSessions = new Set<string>();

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
  // Partial messages, when asked for: a thinking phase with a summary, then the text word by word.
  const thinkMs = Number(process.env.FAKE_AGENT_THINK_MS ?? 1500);
  const partial = Boolean(options.includePartialMessages);
  const stream = (event: Record<string, unknown>) => msg({ type: 'stream_event', parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID(), event });
  const THOUGHTS = [
    'Looking at how the config is loaded and where the port comes from. The tests should tell me whether anything depends on 3000.',
    'The edit is small. Checking the tests cover the fallback before running them.',
    'Weighing whether this needs more than one file. Probably not: one module owns the setting.',
  ];
  let thoughts = 0;
  async function* chunks(kind: 'thinking' | 'text', text: string, ms: number): AsyncGenerator<SDKMessage> {
    const parts = text.match(/\S+\s*/g) ?? [text];
    for (const part of parts) {
      yield stream({ type: 'content_block_delta', index: kind === 'thinking' ? 0 : 1, delta: kind === 'thinking' ? { type: 'thinking_delta', thinking: part } : { type: 'text_delta', text: part } });
      await sleep(ms / parts.length);
    }
  }
  /** The model starting a message: a beat of thinking, streamed as a summary. */
  async function* startMessage(): AsyncGenerator<SDKMessage> {
    if (!partial) return;
    yield stream({ type: 'message_start', message: { id: `msg_${randomUUID().slice(0, 8)}` } });
    yield stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    await sleep(thinkMs * 0.3);
    yield* chunks('thinking', THOUGHTS[thoughts++ % THOUGHTS.length], thinkMs * 0.7);
    yield stream({ type: 'content_block_stop', index: 0 });
  }
  /** Text, streamed word by word, then stored whole. */
  async function* say(text: string): AsyncGenerator<SDKMessage> {
    yield* startMessage();
    if (partial) {
      yield stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
      yield* chunks('text', text, Math.min(2500, text.length * 18));
      yield stream({ type: 'content_block_stop', index: 1 });
    }
    yield assistant([{ type: 'text', text }]);
  }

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
    yield* startMessage();
    yield assistant([{ type: 'tool_use', id, name, input }]);
    await sleep(stepMs);
    yield toolResult(id, output);
    for (const said of await boundary(id)) {
      // What a call adds for the agent isn't part of what was said.
      const text = said.replace(/^<voice-call>.*?<\/voice-call>\s*(?:<cut-off>.*?<\/cut-off>\s*)?/s, '');
      heard.push(text);
      // Told it was talked over (a call's cut-off note), it says so, as the real agent might.
      const cut = /<cut-off>/.test(said) ? 'Sorry, go ahead. ' : '';
      yield* say(`${cut}Noted, you said: “${text}”. I'll take that into account as I go.`);
    }
  }

  async function* firstTurn(prompt: string): AsyncGenerator<SDKMessage, string> {
    yield* say(`I'll look at how the project is laid out first, then make the change for: **${prompt.slice(0, 60)}**.`);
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
    yield* startMessage();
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
    yield* say(summary);
    return summary;
  }

  async function* laterTurn(prompt: string): AsyncGenerator<SDKMessage, string> {
    yield* say(`Picking up your message: **${prompt.slice(0, 80)}**`);
    yield* tool('Read', { file_path: `${cwd}/README.md` }, '# Project\n\nRun it with `npm start`.');
    const summary = `Done. I checked the README for “${prompt.slice(0, 60)}”; nothing else needed changing.`;
    yield* say(summary);
    return summary;
  }

  /** A reply with each kind of picture: a chart, a diagram and an image shown by its path. */
  async function* picturesTurn(): AsyncGenerator<SDKMessage, string> {
    const dir = path.join(tmpdir(), 'control-centre-fake');
    mkdirSync(dir, { recursive: true });
    const image = path.join(dir, 'plot.png');
    copyFileSync(path.join(APP_ROOT, 'web', 'public', 'apple-touch-icon.png'), image);
    const chart = {
      title: 'Build time by step',
      data: { values: [{ step: 'Typecheck', s: 6.2 }, { step: 'Server build', s: 3.1 }, { step: 'Web build', s: 2.9 }, { step: 'Boot check', s: 4.4 }] },
      mark: 'bar',
      encoding: { y: { field: 'step', type: 'nominal', sort: '-x', title: null }, x: { field: 's', type: 'quantitative', title: 'Seconds' }, tooltip: [{ field: 'step' }, { field: 's' }] },
    };
    const reply = [
      'Here is how the deploy spends its time.',
      '```chart\n' + JSON.stringify(chart) + '\n```',
      'And the path a deploy takes:',
      '```mermaid\nflowchart TD\n  A[Push to main] --> B[Release tags vX.Y.Z]\n  B --> C[Updater sees the tag]\n  C --> D{Tree clean?}\n  D -- yes --> E[Typecheck and build]\n  D -- no --> C\n  E --> F[Boot check on a spare port]\n  F --> G[Restart when no agent runs]\n```',
      `The logo, rendered:\n\n![The control centre logo](${image})`,
    ].join('\n\n');
    yield* say(reply);
    return reply;
  }

  /** Asks the user two questions, as AskUserQuestion does, and says what came back. */
  async function* questionTurn(): AsyncGenerator<SDKMessage, string> {
    yield* say('Before I start, a couple of choices only you can make.');
    const id = randomUUID();
    const input = {
      questions: [
        {
          question: 'Which database should the import write to?',
          header: 'Database',
          multiSelect: false,
          options: [
            { label: 'SQLite (Recommended)', description: 'One file next to the app, nothing to run.' },
            { label: 'Postgres', description: 'The shared server, if others need the data.', preview: 'DATABASE_URL=postgres://localhost/import' },
          ],
        },
        {
          question: 'Which checks should run after it?',
          header: 'Checks',
          multiSelect: true,
          options: [
            { label: 'Row counts', description: 'Compare counts against the source.' },
            { label: 'Duplicates', description: 'Look for repeated ids.' },
            { label: 'Spot check', description: 'Print ten random rows.' },
          ],
        },
      ],
    };
    yield* startMessage();
    yield assistant([{ type: 'tool_use', id, name: 'AskUserQuestion', input }]);
    const decision = options.canUseTool
      ? await options.canUseTool('AskUserQuestion', input, { signal, suggestions: [], toolUseID: id } as never)
      : { behavior: 'deny' as const, message: 'No way to ask' };
    if (interrupted) return '';
    const answers = decision?.behavior === 'allow' ? (decision.updatedInput as { answers?: Record<string, string> } | undefined)?.answers : undefined;
    const output = answers
      ? `User has answered your questions: ${Object.entries(answers).map(([q, a]) => `"${q}"="${a}"`).join(', ')}.`
      : decision?.behavior === 'deny' ? decision.message : 'No answers came back';
    yield toolResult(id, output, !answers);
    await boundary(id);
    const summary = answers
      ? `Got it.\n\n${Object.entries(answers).map(([q, a]) => `- ${q} **${a}**`).join('\n')}`
      : `No answers, so I'll go with SQLite and row counts. (${output})`;
    yield* say(summary);
    return summary;
  }

  /** Calls one of the control centre's messaging tools, as the real agent would. */
  async function* controlTool(name: 'list_chats' | 'send_message', input: Record<string, string | undefined>): AsyncGenerator<SDKMessage, string> {
    const id = randomUUID();
    yield* startMessage();
    yield assistant([{ type: 'tool_use', id, name: `mcp__control-centre__${name}`, input }]);
    await sleep(stepMs);
    const handlers = runTools.get(String(options.env?.CONTROL_CENTRE_RUN_ID));
    let output: string;
    let failed = false;
    try {
      if (!handlers) throw new Error('No control-centre tools in this run');
      output = name === 'list_chats' ? handlers.list(input.query) : handlers.send(input.to!, input.message!, input.reply_to);
    } catch (err) {
      output = (err as Error).message;
      failed = true;
    }
    yield toolResult(id, output, failed);
    for (const text of await boundary(id)) heard.push(text);
    return output;
  }

  /** A turn about messaging other chats, or answering one: null when the prompt isn't one. */
  async function* messagingTurn(prompt: string): AsyncGenerator<SDKMessage, string | null> {
    const incoming = /^<agent-message from="([^"]+)" id="([^"]+)"(?: reply_to="([^"]+)")?>\n([\s\S]*)\n<\/agent-message>/.exec(prompt);
    if (incoming) {
      const [, from, id, replyTo, body] = incoming;
      if (/\bping\b/i.test(body)) {
        const out = yield* controlTool('send_message', { to: from, message: 'ping', reply_to: id });
        return `Pinged ${from} back. (${out})`;
      }
      if (replyTo) {
        const summary = `${from} answered: “${body.slice(0, 120)}”. Nothing more to send.`;
        yield* say(summary);
        return summary;
      }
      yield* say(`A message from ${from}. Checking, then answering.`);
      yield* tool('Read', { file_path: `${cwd}/README.md` }, '# Project\n\nRun it with `npm start`.');
      const out = yield* controlTool('send_message', { to: from, message: `Got it: “${body.slice(0, 200)}”. The README says to run it with npm start.`, reply_to: id });
      const summary = `Answered ${from}. (${out})`;
      yield* say(summary);
      return summary;
    }
    const send = /\bmessage\s+@?([\w.-]+\/[\w.-]+)\s*[:,-]?\s*([\s\S]*)/i.exec(prompt);
    if (send) {
      const out = yield* controlTool('send_message', { to: send[1], message: send[2].trim() || 'Hello from the other chat.' });
      const summary = `Sent it. ${out}`;
      yield* say(summary);
      return summary;
    }
    if (/\blist chats\b/i.test(prompt)) {
      const out = yield* controlTool('list_chats', {});
      const summary = `These are the chats I can message:\n\n\`\`\`\n${out}\n\`\`\``;
      yield* say(summary);
      return summary;
    }
    return null;
  }

  /** A turn on a voice call: short spoken sentences, a question back, one quick look at a file. */
  async function* voiceTurn(said: string): AsyncGenerator<SDKMessage, string> {
    yield* say(`Okay. You said ${said.slice(0, 80)}. Let me check one thing in the project.`);
    yield* tool('Read', { file_path: `${cwd}/README.md` }, '# Project\n\nRun it with `npm start`.');
    const reply = 'All right, I had a look. It starts with npm start, and nothing needs changing. What would you like to do next?';
    yield* say(reply);
    return reply;
  }


  async function* run(): AsyncGenerator<SDKMessage> {
    const started = Date.now();
    const hours = (h: number) => Math.round(Date.now() / 1000 + h * 3600);
    let prompt = await nextPrompt();
    let turn = 0;
    // /compact, between turns or while background work runs.
    async function* compact(): AsyncGenerator<SDKMessage> {
      const pre = contextUsed.get(sessionId) ?? 20_000;
      yield msg({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId });
      await sleep(stepMs * 3);
      if (interrupted) return;
      const post = 38_000;
      contextUsed.set(sessionId, post);
      yield msg({ type: 'system', subtype: 'compact_boundary', session_id: sessionId, compact_metadata: { trigger: 'manual', pre_tokens: pre, post_tokens: post } });
      yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: '', total_cost_usd: 0.0412 * turn + 0.01, duration_ms: Date.now() - started, num_turns: 6 * turn });
    }
    while (prompt !== null && !interrupted) {
      turn++;
      yield msg({ type: 'system', subtype: 'init', session_id: sessionId, model: options.model ?? 'claude-opus-5-5[1m]', cwd, permissionMode: options.permissionMode, tools: ['Read', 'Bash'] });
      if (turn === 1) {
        yield msg({ type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: hours(3), unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: hours(3) }, seven_day: { utilization: 0.18, resetsAt: hours(80) } } } });
      }
      await sleep(300);
      // Claude's safeguards flag a session once, and every resume of it after that.
      if (/\bsafeguards\b/i.test(prompt)) flaggedSessions.add(sessionId);
      if (flaggedSessions.has(sessionId)) {
        const error = `API Error: Opus 5.5 (1M context)'s safeguards flagged this session (https://www.anthropic.com/legal/aup). Claude Code can't respond to your last message with Opus 5.5 (1M context).\n\nTry rephrasing the request in a new session or change your model.\n\nDetails: \`[cyber]\`\n\nRequest ID: req_fake`;
        yield assistant([{ type: 'text', text: error }]);
        yield msg({ type: 'result', subtype: 'success', is_error: true, session_id: sessionId, result: error, total_cost_usd: 0, duration_ms: Date.now() - started, num_turns: turn });
        throw new Error('Claude Code process exited with code 1');
      }
      if (prompt.trim() === '/compact') {
        yield* compact();
        if (interrupted) return;
        prompt = await nextPrompt();
        continue;
      }
      // A chat started from a task carries the task ahead of what you wrote; the script answers your words.
      prompt = prompt.replace(/^<task>.*?<\/task>\s*/s, '');
      // Sends of its own that failed are mentioned, then it carries on.
      const failures = /^(?:<agent-message-failed[^>]*>.*?<\/agent-message-failed>\s*)+/s.exec(prompt);
      if (failures) {
        prompt = prompt.slice(failures[0].length);
        yield* say(`A message I sent earlier didn't get through: ${failures[0].replace(/<[^>]+>/g, ' ').trim()}`);
      }
      const messaged = yield* messagingTurn(prompt);
      if (messaged !== null) {
        if (interrupted) return;
        yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: messaged, total_cost_usd: 0.0105 * turn, duration_ms: Date.now() - started, num_turns: 2 * turn, modelUsage: { fake: { inputTokens: 1200 * turn, outputTokens: 300 * turn } } });
        prompt = await nextPrompt();
        continue;
      }
      const voice = /^<voice-call>.*?<\/voice-call>\s*(?:<cut-off>.*?<\/cut-off>\s*)?/s.exec(prompt);
      const summary = yield* voice
        ? voiceTurn(prompt.slice(voice[0].length))
        : /\bchart\b/i.test(prompt)
          ? picturesTurn()
          : /\bquestions?\b/i.test(prompt)
            ? questionTurn()
          : turn === 1
            ? firstTurn(prompt)
            : laterTurn(prompt);
      if (interrupted) return;
      const step = Number(process.env.FAKE_AGENT_CONTEXT_STEP ?? 0.2) * WINDOW;
      contextUsed.set(sessionId, Math.min(WINDOW, (contextUsed.get(sessionId) ?? 20_000) + step));
      // A background job is listed as it starts, within the turn, as Claude Code does.
      const background = /background/i.test(prompt);
      const task = { task_id: randomUUID().slice(0, 8), task_type: 'local_bash', description: 'Run the nightly import' };
      // Its output goes to a file, as Claude Code's does, a line a second with a progress bar redrawn by \r.
      const outputDir = path.join(tmpdir(), 'control-centre-fake', 'tasks');
      const outputFile = path.join(outputDir, `${task.task_id}.output`);
      let progress: ReturnType<typeof setInterval> | undefined;
      if (background) {
        const id = randomUUID();
        yield assistant([{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm run import', description: task.description, run_in_background: true } }]);
        mkdirSync(outputDir, { recursive: true });
        writeFileSync(outputFile, '> import\n\x1b[32mStarting the nightly import\x1b[0m\n');
        let n = 0;
        progress = setInterval(() => {
          n++;
          const bar = (k: number) => `[${'#'.repeat(k % 21)}${' '.repeat(20 - (k % 21))}] ${Math.min(100, k * 4)}%`;
          appendFileSync(outputFile, `Imported batch ${n}: ${n * 12} games\n${n % 3 === 0 ? `${bar(n - 1)}\r${bar(n)}\n` : ''}`);
        }, 1000);
        signal.addEventListener('abort', () => clearInterval(progress), { once: true });
        yield toolResult(id, `Command running in background with ID: ${task.task_id}. Output is being written to: ${outputFile}`);
        yield msg({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [task] });
      }
      yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: summary, total_cost_usd: 0.0412 * turn, duration_ms: Date.now() - started, num_turns: 6 * turn });
      if (background) {
        // Messages that arrive while it runs are answered; the agent wakes when it finishes.
        const until = Date.now() + Number(process.env.FAKE_AGENT_BACKGROUND_MS ?? 600_000);
        while (Date.now() < until && !interrupted && !signal.aborted) {
          if (!inbox.length) await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, until - Date.now());
            wake = () => (clearTimeout(timer), resolve());
            signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
          });
          const said = inbox.shift();
          if (said === undefined || interrupted) continue;
          if (said.trim() === '/compact') {
            yield* compact();
            continue;
          }
          const reply = `The import is still running in the background. About “${said.slice(0, 60)}”: noted, I'll fold that in.`;
          yield* say(reply);
          yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: reply, total_cost_usd: 0.0412 * turn, duration_ms: Date.now() - started, num_turns: 6 * turn });
        }
        clearInterval(progress);
        if (interrupted || signal.aborted) return;
        yield msg({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [] });
        const done = 'The background job finished. Everything passed.';
        yield* say(done);
        yield msg({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: done, total_cost_usd: 0.0412 * turn, duration_ms: Date.now() - started, num_turns: 6 * turn });
      }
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
    async getContextUsage() {
      const used = contextUsed.get(sessionId) ?? 20_000;
      return { totalTokens: used, maxTokens: WINDOW, percentage: Math.round((used / WINDOW) * 100) };
    },
  };
};
