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

Use Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `ci:`; `!` for breaking changes). A commit-msg hook runs commitlint and rejects anything else. Each push to `main` runs semantic-release in GitHub Actions, which tags `vX.Y.Z` for `feat`/`fix` commits. The updater LaunchAgent on this Mac (`scripts/service.sh update`, every 5 minutes) deploys new tags, so after pushing a release-worthy commit you don't need to deploy by hand. Leave `main` clean when you finish: the updater waits while there are uncommitted changes.

## Conventions

- Keep the server bound to 127.0.0.1. Permission modes: auto (default), full (bypassPermissions), edits, ask, readonly.
- UI: native-feeling grouped lists, large Bricolage titles, coloured project monograms. Amber is reserved for "needs your approval"; violet is the accent. Copy is plain, sentence case, says what happens.
- Mobile first: test at 390px wide; tap targets at least 44px.
