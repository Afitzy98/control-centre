# Control centre

A small web app for running Claude Code agents in your local project folders, built to be used from your phone.

- **Projects:** register folders (work repos, research, side projects). Each shows whether it has a CLAUDE.md, its git branch and uncommitted changes.
- **Chats:** open a project and start a chat, and an agent starts in that folder through the Claude Agent SDK, with your CLAUDE.md files and Claude Code settings loaded. Output streams live. The General project is your home folder, for any chat or for checking things on the Mac.
- **Permission modes:** Auto by default, Full access when you want no checks, and stricter modes for repos you want to watch. When an agent does ask, you get the command or diff and Allow, Allow for run, or Deny with a note.
- **Follow-ups:** reply in a chat to continue the same session. Each reply is a run in that chat.
- **Dictation:** the mic button in the message box types what you say, where the browser supports speech recognition.
- **History:** every chat, its transcript, duration and estimated cost are kept in SQLite.

It is one Node process serving both the API and the web UI on one port, bound to `127.0.0.1`. Tailscale Serve makes it reachable from your phone over your tailnet only.

## Requirements

- macOS with Node.js 22.13 or newer (uses the built-in `node:sqlite`).
- Claude Code credentials: either an `ANTHROPIC_API_KEY`, or your existing Claude Code login on the Mac. See [Authentication](#authentication).
- Tailscale on the Mac and your phone, for remote access.

## Set up

```bash
cd control-centre
npm install
cp .env.example .env
```

Edit `.env`: set `TAILSCALE_USERS` to your Tailscale login (see [Access](#access)), and set `PROJECT_ROOTS` to the folders your projects live in (for example `~/code,~/research`). The "Add project" screen lists the folders one level inside them.

Try it in the foreground first:

```bash
npm run build
npm start              # http://127.0.0.1:4600
```

## Run it as a service

```bash
scripts/service.sh install
```

This builds the app and installs a LaunchAgent (`~/Library/LaunchAgents/com.<you>.control-centre.plist`). It starts when you log in and restarts if it crashes. The `PATH` from the shell you run the install in is saved into the service, so agents' commands find the same `git`, `brew` tools and so on.

Other commands: `scripts/service.sh restart` (rebuild and restart after changes), `deploy` (build, check the new build starts, then restart once no agent is running, which is how an agent ships changes to this app from inside it), `update` and `auto-update on|off` (see below), `status`, `logs`, `uninstall`. Logs are in `~/Library/Logs/control-centre/`. If you change Node versions (for example with nvm), run `install` again, because the service records the path to `node`.

### Releases and auto-deploy

Every push to `main` runs `.github/workflows/release.yml`: it checks commit messages, typechecks, builds, then [semantic-release](https://semantic-release.gitbook.io) tags a new version and publishes GitHub release notes when there are `feat:` or `fix:` commits (a `!` or `BREAKING CHANGE:` footer makes a major release). The version lives in the git tag only; nothing is committed back.

`install` also turns on an updater LaunchAgent that runs `scripts/service.sh update` every 5 minutes. When a new `v*` tag appears it fast-forwards `main` to it and runs `deploy`. It waits, rather than touching anything, while `main` has uncommitted changes, another branch is checked out, or local `main` has diverged. A release that fails to deploy is skipped until a newer one. Turn it on or off with `scripts/service.sh auto-update on|off`; its log is `~/Library/Logs/control-centre/updater.log`, and `status` shows the deployed release.

Commits must follow [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, …). `npm install` sets up a commit-msg hook that checks this with commitlint.

Two macOS details that affect an always-on service:

- **Sleep:** nothing runs while the Mac is asleep. To keep it reachable on power, turn on "Prevent automatic sleeping on power adapter when the display is off" in System Settings → Battery → Options.
- **Protected folders:** a background process can't read Desktop, Documents, Downloads or iCloud Drive without permission, and will fail quietly there. Keep projects somewhere like `~/code`, or give the `node` binary Full Disk Access in System Settings → Privacy & Security.

## Use it from your phone with Tailscale

On the Mac:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4600
```

If you use the Mac App Store version of Tailscale, the CLI is at `/Applications/Tailscale.app/Contents/MacOS/Tailscale`. Serve may ask you to enable HTTPS certificates for your tailnet the first time.

It prints an address like `https://your-mac.your-tailnet.ts.net`. Open it on your phone (or on the Mac) and you're in, then use Share → Add to Home Screen so it opens like an app. `tailscale serve status` shows the mapping and `tailscale serve reset` removes it.

Use `serve`, not `funnel`. Funnel publishes to the public internet.

### Access

The app stays bound to `127.0.0.1`, so nothing on your local network can reach it directly. Tailscale Serve adds a `Tailscale-User-Login` header to every request from your tailnet, and the app lets in the logins listed in `TAILSCALE_USERS` with no password. It also requires the request's Host to be a `*.ts.net` name, so a web page open on the Mac can't reach the app through localhost.

`CONTROL_TOKEN` is optional. Set it (`npm run token`) if you want `http://127.0.0.1:4600` to show a token login, or to call the API from a tagged tailnet device, which Serve sends without a user header.

## Permission modes

Each project has a default, and you can change it per message with the pill under the message box.

| Mode | What happens |
| --- | --- |
| Auto | The default. Claude Code's classifier runs what it judges safe and asks you only when unsure. |
| Full access | Every edit and command runs with no checks (Claude Code's bypass mode). |
| Edits only | File edits run freely. Commands wait for your approval. |
| Ask me | Every edit and command waits for your approval. |
| Read only | Reads and searches. Edits and commands are removed, nothing prompts. |

With Full access, an agent can run any command your user account can, and anyone signed in to your tailnet can start one. Keep the app on `tailscale serve`.

Allow rules already in your Claude Code settings still apply in Auto, Edits only and Ask me. "Allow for run" adds the rule for that session only and doesn't write to any settings file.

## Authentication

With `ANTHROPIC_API_KEY` set in `.env`, agents use the API key and usage is billed to your Console account. With it empty, the SDK falls back to the Claude Code login already on the Mac.

Anthropic's Claude Code legal and compliance page says Pro and Max usage limits assume ordinary, individual use of Claude Code and the Agent SDK, and that developers building products on the Agent SDK should use API key authentication. Read it and decide which fits: https://code.claude.com/docs/en/legal-and-compliance

`MAX_BUDGET_USD` in `.env` caps the estimated spend of a single run.

## Development

```bash
npm run dev            # server with reload on :4600, Vite UI with hot reload on :5173
FAKE_AGENT=1 npm run dev:server   # scripted agent that spends nothing, for UI work
npm run typecheck
```

```
server/src/
  index.ts        routes, SSE stream, static UI
  runs.ts         run manager: starts agents, maps SDK messages to events, approvals, stop
  projects.ts     project registry, folder discovery, git status
  auth.ts         Tailscale identity, optional token login and Bearer header
  db.ts           SQLite schema (projects, runs, events, kv)
  usage.ts        the subscription's session and weekly use, from each run's rate_limit_event
  models.ts       the models and effort levels Claude Code offers, cached
  icons.ts        project logos: the icons folder, detection in the repo, safe serving
  agent.ts        SDK entry point (fake-agent.ts when FAKE_AGENT=1)
web/src/
  shell.tsx       sidebar (a drawer on a phone), phone top bar, shared project and live-run data
  pages/          Home, ProjectPage, ProjectSettings, ChatPage (and new chat), AddProject
  transcript.tsx  turns a run's events into text, tool steps, approvals and the result
  Composer.tsx    the message box: dictation, send or stop, permission mode, model
  Usage.tsx       session and weekly usage: sidebar footer, phone overview, composer pills
  ModelPicker.tsx model and effort, as in Claude Code's /model
  Logo.tsx        the logo tile, same drawing as public/icon.svg
  components.tsx  lists, monograms, status icons, select pills, markdown rendering
scripts/service.sh  launchd install and management
```

## API for scripts

Requests from your own tailnet devices through the `.ts.net` address need no credentials, so other machines can drive it, for example a Telegram bot on the Pi. Tagged devices and local scripts use `Authorization: Bearer <CONTROL_TOKEN>`, which the examples below include.

A chat is a first run plus its follow-ups; its id is the first run's id.

```bash
# Start a chat (returns the run; its chat_id is the chat)
curl -X POST https://your-mac.your-tailnet.ts.net/api/runs \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"projectId":"<id>","prompt":"Summarise what changed this week"}'

# Follow up in it. Resumes the chat's session and keeps its permissions and model unless you pass them.
curl -X POST .../api/runs -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"chatId":"<chatId>","prompt":"Now open a PR"}'

# Follow one run (Server-Sent Events, closes when the run ends)
curl -N -H "Authorization: Bearer $TOKEN" https://your-mac.your-tailnet.ts.net/api/runs/<runId>/events

# Follow a whole chat (stays open as follow-ups join; resume with Last-Event-ID or ?after=<id>)
curl -N -H "Authorization: Bearer $TOKEN" .../api/chats/<chatId>/events

# Answer an approval: allow | allow_session | deny
curl -X POST .../api/runs/<runId>/approvals/<approvalId> -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"decision":"allow"}'
```

Other endpoints: `GET /api/projects`, `POST /api/projects {path}`, `GET /api/projects/:id` (with its chats), `GET /api/chats/:id` (its runs), `GET /api/runs` (`?projectId=`, `?live=1`), `GET /api/runs/:id`, `POST /api/runs/:id/stop`, `GET /api/usage` (the subscription's session and weekly use, as the latest run reported it), `GET /api/models` (models and effort levels to offer), `GET /api/projects/:id/icon`. `POST /api/chats/:id/messages {text}` (joins the running agent at its next step, or starts the chat's next run), `DELETE /api/chats/:id/messages/:eventId` (cancels one still queued). `POST /api/runs` also takes `effort` (`low`, `medium`, `high`, `xhigh` or `max`).

Project logos are found automatically (`branding/*logo*`, `public/favicon.svg`, `public/icon.svg`, `app/icon.svg`, `static/icon.svg`), or put one at `DATA_DIR/icons/<project-name>.svg`, or set a path in the project's settings.

## Ideas for next steps

- A push notification when a run needs approval or finishes (ntfy or Pushover from `runs.ts`).
- Scheduled runs per project, such as a nightly dependency check.
- A git diff view of what a run changed, with a commit button.
- Running each task in its own git worktree so parallel agents in one repo don't collide.
