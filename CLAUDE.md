# Control centre

Personal web app that runs Claude Code agents (via `@anthropic-ai/claude-agent-sdk`) in local project folders, used mainly from a phone over Tailscale.

## Stack

- Server: Node 22.13+, TypeScript (NodeNext ESM, `.js` import suffixes), Express 5, built-in `node:sqlite`. Source in `server/src`, built to `dist/server`.
- Web: React 19 + Vite, no router or UI library (hash routes in `App.tsx`), lucide-react icons, marked + DOMPurify for agent markdown, fonts bundled via @fontsource (Bricolage Grotesque titles, Geist text, Geist Mono code). Source in `web/src`, built to `dist/web` and served by the server.
- Service: macOS LaunchAgent managed by `scripts/service.sh`. `scripts/service.sh awake on` (needs the user's password once) adds a root LaunchDaemon that sets `pmset disablesleep` while on the charger and clears it on battery, so the Mac keeps serving with the lid closed.

## Commands

- `npm run dev`: server (tsx watch, :4600) and Vite (:5173, proxies /api).
- `FAKE_AGENT=1 npm run dev:server`: scripted agent, no tokens spent.
- `npm run typecheck` before finishing any change; `npm run build` must pass.

## How a run works

`RunManager.start` inserts a run row and calls the SDK's `query()` with `cwd` set to the project. Each SDK message is reduced to a small event (`init`, `text`, `tool_use`, `tool_result`, `approval`, `approval_resolved`, `result`, `status`, `error`, `end`), stored in the `events` table and pushed to SSE listeners. The UI replays events from the start, so anything the UI shows must be derivable from stored events.

A chat is a first run plus its follow-ups: `runs.chat_id` is the first run's id, and a follow-up (`POST /api/runs` with `chatId`) resumes the chat's latest session. The chat screen replays `/api/chats/:id/events`, which orders events by the `events` rowid and stays open as runs join.

Output streams live: runs set `includePartialMessages` and summarised adaptive thinking, and `RunManager` turns each `stream_event` delta into a transient `text_delta` or `thinking` event. These are pushed to chat listeners but never stored, and sent over SSE with no `id:` line, so Last-Event-ID only names stored events. Each carries its block key and character offset, and a newly connected stream gets the block in progress as a full snapshot, so a reconnect neither drops nor doubles text. The complete `text` event is still stored as before, and the live draft gives way to it. Fast mode is per run (`runs.fast`, sent as `settings.fastMode`); whether it applied is in the `init` and `result` events (`fastMode`, `fastModeReason`).

A call takes the whole screen, like a phone call (no transcript or tool calls; approvals as a short amber question), and voice runs are always fast mode. Voice calls (`Call.tsx`, `speech.ts`) run in the browser: Web Speech recognition listens until a 2 s pause (one turn spans as many recognizers as Safari needs, since it stops its own after a breath), the words go to `POST /api/chats/:id/messages` (or `/api/runs` from a new chat) with `voice: true`, and speech synthesis reads the reply aloud a sentence at a time from the live drafts, then the stored `text` events. The server passes a voice message to the agent behind a `<voice-call>` note asking for short spoken replies and one question at a time; the stored prompt and the chat show only what was said. Approvals can be answered aloud with a yes or a no. The voice is made on this Mac by Kokoro (`server/src/tts.ts`, `POST /api/speech`, a few women's voices), run in a worker process (`tts-worker.ts`) because ONNX Runtime aborts the process that loaded it on exit; the model (~330 MB) lives in `DATA_DIR/models`, starts when a call does and stops after 30 idle minutes. The phone plays each sentence through one audio element unlocked by the tap that starts the call, asks for the next while one plays, sets `navigator.audioSession` to playback while speaking (an iPhone otherwise sends it to the earpiece once the mic has been used), and falls back to the device's own voice for the rest of the call if the Mac's can't answer or the phone won't play it. The orb follows the voice: `Speaker.level()` reads a loudness envelope taken from each sentence's WAV. No keys and no extra tokens.

Images can go with any message: attached, pasted or dropped in the composer (`attachments.ts` shrinks them to 2000px and under 3.5 MB), uploaded at once to `POST /api/uploads` and kept in `DATA_DIR/uploads` under random ids. A message carries their ids (`images` on `/api/runs` and `/api/chats/:id/messages`, and in the `prompt` and `user_message` events); `RunManager` hands them to the agent as base64 image blocks before the text. `GET /api/uploads/:id` serves them (image types only, `CSP: sandbox`) for the chat's bubbles.

Approvals come from the SDK's `canUseTool` callback; the promise resolves when the UI posts a decision. Permission profiles map to SDK options in `RunManager.buildOptions`.

Runs use streaming input: `RunManager` owns each run's input stream and pushes the first prompt into it. A message sent while the agent works (`POST /api/chats/:id/messages`) is stored as a `user_message` event and held in the run's queue, where `DELETE /api/chats/:id/messages/:eventId` can still cancel it. It is handed to the SDK at the next turn boundary: a `PostToolUse`/`PostToolUseFailure` hook (Claude Code waits for these before its next request and folds in what arrived), or a `result`, which then starts another turn in the same run. Handing over emits `user_message_delivered`. A `result` with nothing queued closes the input, so the run finishes. Anything that arrives after that, or is still queued when the run ends (including after Stop, which never delivers), starts the chat's next run (`user_message_moved`), so no message is lost. With no run going, the endpoint starts a follow-up.

## Changing this app from inside it

You are probably running inside the control centre service itself. Restarting it with `scripts/service.sh restart`, `launchctl kickstart`, or by killing the node process also kills you, cuts off the run the user is watching, and marks it interrupted.

To ship a change, run `scripts/service.sh deploy`. It runs typecheck and build, starts the new build on a spare port to check it boots, then asks the service to restart once no agent is running, which is usually right after your run ends. If any step fails, the running service is left alone. Fix the problem and deploy again.

The server serves the UI from a copy of `dist/web` taken at startup (`server/src/build.ts`, kept in `DATA_DIR/web/<build id>`), so a rebuilt `dist/` never reaches the browser before its server does. `/api/meta` gives the build id and, while a restart waits, the runs it waits on (`background` for one idle on background work); the UI shows an update banner with Restart now (`POST /api/restart`, which interrupts those runs) and reloads onto the new build after the restart. A run can't hold a restart up after its agent has gone: `RunManager` starts Claude Code itself (`spawnClaudeCodeProcess`, as the SDK would) and closes a run still open 15 s after its process exits (done if it was only waiting on background work, otherwise an error saying so). Deploy prints the other runs holding the restart up (agents get `CONTROL_CENTRE_RUN_ID`, so their own run is told apart): say the change isn't live yet when it does.

## Commits and releases

You may commit, push to `main`, open issues and PRs, and merge them without asking. Never force-push or rewrite `main`'s history.

Use Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `ci:`; `!` for breaking changes). A commit-msg hook runs commitlint and rejects anything else. Each push to `main` runs semantic-release in GitHub Actions, which tags `vX.Y.Z` for `feat`/`fix` commits. The updater LaunchAgent on this Mac (`scripts/service.sh update`, every 5 minutes) deploys new tags, so after pushing a release-worthy commit you don't need to deploy by hand. Leave `main` clean when you finish: the updater waits while there are uncommitted changes.

## Conventions

- Keep the server bound to 127.0.0.1. Permission modes: auto (default), full (bypassPermissions), edits, ask, readonly.
- UI: a persistent sidebar on desktop (≥ 900px, collapsible, remembered in localStorage) that becomes a drawer on a phone, opened from the top bar; content in a centred ~736px column; grouped lists, rounded cards, large Bricolage titles, Geist text, Geist Mono for small labels, meta lines and the usage meters. Copy is plain, sentence case, says what happens.
- Colour (tokens at the top of `web/src/styles.css`, dark and light): terminal colours. A near-black charcoal base with a faint green tint (`#0b0e0d`; light is paper white `#f7f8f6`); phosphor green (`--accent`) for the brand, sending, the active nav and focus rings, cyan (`--cyan`) as its partner, and at most a subtle green-to-cyan gradient (`--grad`). Green also means done; terminal red means failed and usage near its limit. Amber is reserved for "needs your approval": nothing else may be yellow or amber, and the approval sheet stays the loudest thing on screen. Monogram hues skip the amber-to-olive band.
- Animations: render spinners with `Spinner`, the working dots with `Dots`, and give any other endless animation `ref={syncAnimations}`. All of them then share one clock (`startTime = 0`), so two spinners never turn out of step.
- Logo: a green-to-cyan `>_` on a charcoal tile. `Logo.tsx`, `web/public/icon.svg` and `apple-touch-icon.png` (180×180, full bleed, rendered from the SVG) are the same drawing; change them together, and copy the SVG to `DATA_DIR/icons/control-centre.svg`.
- Usage: `server/src/usage.ts` keeps the latest `rate_limit_event` reading per window in the `kv` table; `/api/usage` serves it. `Usage.tsx` shares one poll between the sidebar footer, the phone's overview and the pills beside the composer. Readings only change while an agent runs, so always show their age. Near full is red, never amber. API-key logins get none and the meters hide.
- Models: `server/src/models.ts` asks Claude Code for its model list (a session opened and closed before any prompt, so no tokens), caches it a day in `kv`, and falls back to a short static list (and always under FAKE_AGENT). "Default" is labelled with the model the latest default run reported in its `init` event. Effort and fast mode are per run (`runs.effort`, `runs.fast`); follow-ups inherit model, effort and fast.
- Project logos: `projects.icon` is a path to an image (NULL until looked for, '' for none), served only through `/api/projects/:id/icon` (image types only, `CSP: sandbox`) and shown in an `<img>`, never inlined. On add and at startup a NULL icon is filled from `DATA_DIR/icons/<slug>.svg`, then from the repo (`server/src/icons.ts`). Logos designed for a project live in `DATA_DIR/icons`, not in its repo.
- Composer keys: with a physical keyboard Enter sends and Shift+Enter adds a line; on a phone Enter adds a line. Cmd/Ctrl+Enter sends everywhere; nothing sends while an IME is composing.
- Mobile first: test at 390px wide with no horizontal scroll; tap targets at least 44px (hover styles only under `(hover: hover)`).
