# Control centre

Personal web app that runs Claude Code agents (via `@anthropic-ai/claude-agent-sdk`) in local project folders, used mainly from a phone over Tailscale.

## Stack

- Server: Node 22.13+, TypeScript (NodeNext ESM, `.js` import suffixes), Express 5, built-in `node:sqlite`. Source in `server/src`, built to `dist/server`.
- Web: React 19 + Vite, no router or UI library (hash routes in `App.tsx`), lucide-react icons, marked + DOMPurify for agent markdown, fonts bundled via @fontsource (Bricolage Grotesque titles, Geist text, Geist Mono code). Source in `web/src`, built to `dist/web` and served by the server.
- Service: macOS LaunchAgent managed by `scripts/service.sh`.

## Commands

- `npm run dev`: server (tsx watch, :4600) and Vite (:5173, proxies /api).
- `FAKE_AGENT=1 npm run dev:server`: scripted agent, no tokens spent.
- `npm run typecheck` before finishing any change; `npm run build` must pass.

## How a run works

`RunManager.start` inserts a run row and calls the SDK's `query()` with `cwd` set to the project. Each SDK message is reduced to a small event (`init`, `text`, `tool_use`, `tool_result`, `approval`, `approval_resolved`, `result`, `status`, `error`, `end`), stored in the `events` table and pushed to SSE listeners. The UI replays events from the start, so anything the UI shows must be derivable from stored events.

A chat is a first run plus its follow-ups: `runs.chat_id` is the first run's id, and a follow-up (`POST /api/runs` with `chatId`) resumes the chat's latest session. The chat screen replays `/api/chats/:id/events`, which orders events by the `events` rowid and stays open as runs join.

Approvals come from the SDK's `canUseTool` callback; the promise resolves when the UI posts a decision. Permission profiles map to SDK options in `RunManager.buildOptions`.

## Changing this app from inside it

You are probably running inside the control centre service itself. Restarting it with `scripts/service.sh restart`, `launchctl kickstart`, or by killing the node process also kills you, cuts off the run the user is watching, and marks it interrupted.

To ship a change, run `scripts/service.sh deploy`. It runs typecheck and build, starts the new build on a spare port to check it boots, then asks the service to restart once no agent is running, which is usually right after your run ends. If any step fails, the running service is left alone. Fix the problem and deploy again. The user reloads the page to see the new UI.

## Commits and releases

You may commit, push to `main`, open issues and PRs, and merge them without asking. Never force-push or rewrite `main`'s history.

Use Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `ci:`; `!` for breaking changes). A commit-msg hook runs commitlint and rejects anything else. Each push to `main` runs semantic-release in GitHub Actions, which tags `vX.Y.Z` for `feat`/`fix` commits. The updater LaunchAgent on this Mac (`scripts/service.sh update`, every 5 minutes) deploys new tags, so after pushing a release-worthy commit you don't need to deploy by hand. Leave `main` clean when you finish: the updater waits while there are uncommitted changes.

## Conventions

- Keep the server bound to 127.0.0.1. Permission modes: auto (default), full (bypassPermissions), edits, ask, readonly.
- UI: a persistent sidebar on desktop (≥ 900px, collapsible, remembered in localStorage) that becomes a drawer on a phone, opened from the top bar; content in a centred ~736px column; grouped lists, large Bricolage titles, gradient project monograms. Copy is plain, sentence case, says what happens.
- Colour (tokens at the top of `web/src/styles.css`, dark and light): a tinted near-black base (`#0b0a12`); violet accent (`--accent`) with a violet-to-pink gradient (`--grad`) for the logo, the send button, primary buttons and the active nav marker; green for done, red for failures and usage near its limit. Amber is reserved for "needs your approval": nothing else may use it, and the approval sheet stays the loudest thing on screen. Monogram hues skip the amber-to-olive band.
- Logo: `Logo.tsx`, `web/public/icon.svg` and `apple-touch-icon.png` (180×180, full bleed, rendered from the SVG) are the same drawing; change them together.
- Usage: `server/src/usage.ts` keeps the latest `rate_limit_event` reading per window in the `kv` table; `/api/usage` serves it. `Usage.tsx` shares one poll between the sidebar footer, the phone's overview and the pills beside the composer. Readings only change while an agent runs, so always show their age. Near full is red, never amber. API-key logins get none and the meters hide.
- Models: `server/src/models.ts` asks Claude Code for its model list (a session opened and closed before any prompt, so no tokens), caches it a day in `kv`, and falls back to a short static list (and always under FAKE_AGENT). "Default" is labelled with the model the latest default run reported in its `init` event. Effort is per run (`runs.effort`, SDK `effort` option); follow-ups inherit model and effort.
- Project logos: `projects.icon` is a path to an image (NULL until looked for, '' for none), served only through `/api/projects/:id/icon` (image types only, `CSP: sandbox`) and shown in an `<img>`, never inlined. On add and at startup a NULL icon is filled from `DATA_DIR/icons/<slug>.svg`, then from the repo (`server/src/icons.ts`). Logos designed for a project live in `DATA_DIR/icons`, not in its repo.
- Composer keys: with a physical keyboard Enter sends and Shift+Enter adds a line; on a phone Enter adds a line. Cmd/Ctrl+Enter sends everywhere; nothing sends while an IME is composing.
- Mobile first: test at 390px wide with no horizontal scroll; tap targets at least 44px (hover styles only under `(hover: hover)`).
