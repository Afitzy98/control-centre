# Control centre

Run Claude Code agents in the project folders on your Mac, from your phone.

You add folders as projects, open a chat in one, and an agent starts in that folder with your CLAUDE.md files and Claude Code settings loaded. You watch it work, answer its questions and approvals, and send it more while it runs. It's one Node process on your Mac, reachable only over your own Tailscale network.

- **Chats** stream live, with each tool step, thinking, background commands' output, and charts or diagrams the agent draws. Reply to carry on the same session. Rename or delete chats with a right click, a long press, or the ⋯ in a chat.
- **Approvals and questions** show the command or diff with Allow, Allow for run, or Deny with a note. When the agent asks you something, you tap an answer.
- **Permission modes** per project or per message: Auto (the default), Full access, Edits only, Ask me, Read only.
- **Images** go with any message: attach, paste or drop them.
- **Voice:** dictate into the message box, or have a voice call with the agent, with speech recognised and spoken on your Mac (optional, Apple Silicon).
- **Usage and context:** your plan's session and weekly use, how full each chat's context is, and a Compact button.
- **This Mac:** CPU, memory, disk, temperatures and battery at a glance.
- **Unread badges**, model and effort picker, and every chat kept in SQLite with its cost.

## What you need

- A Mac (macOS, Apple Silicon or Intel; voice calls need Apple Silicon), or a Windows PC with WSL 2, or Linux with systemd (see [On Windows or Linux](#on-windows-or-linux)).
- [Node.js](https://nodejs.org) 22.13 or newer (`brew install node`, or `nvm install 22`).
- [Claude Code](https://code.claude.com), installed and logged in: `curl -fsSL https://claude.ai/install.sh | bash`, then run `claude` once and log in. Agents use that login. An Anthropic API key works instead (see [Signing in to Claude](#signing-in-to-claude)).
- [Tailscale](https://tailscale.com/download) on the Mac and on your phone, signed in to the same account.

## Set up

```bash
git clone <this repo's URL> ~/control-centre
cd ~/control-centre
scripts/setup.sh
```

The setup script:

1. Checks the things above and tells you what's missing.
2. Writes your settings to `.env`: your Tailscale login (so your devices get in with no password), a login token for the Mac itself, and the folders your projects live in.
3. Builds the app and installs it as a LaunchAgent, so it starts when you log in and restarts if it stops. It also turns on auto-update (see [Updates](#updates)).
4. Runs `tailscale serve` so the app is at `https://<your-mac>.<your-tailnet>.ts.net`, on your tailnet only. Tailscale may ask you to turn on HTTPS certificates the first time.

It asks before each step that changes something (`--yes` takes the defaults), and it's safe to run again.

Then open the address it prints on your phone and use Share → Add to Home Screen, so it opens like an app. On the Mac, `http://127.0.0.1:4600` works too, with `CONTROL_TOKEN` from `.env` as the login.

### First steps in the app

- **Add project** lists the folders inside your project folders. Pick one, or type any path.
- **General** is your home folder, for chats that aren't about one repo.
- Agents do better in a repo with a CLAUDE.md. If one is missing, start a chat with "Read this repo and write a CLAUDE.md covering what it is, how to run it, and the conventions to follow."

### Set up by hand

If you'd rather not use the script:

```bash
npm install
cp .env.example .env     # set TAILSCALE_USERS (or CONTROL_TOKEN) and PROJECT_ROOTS
scripts/service.sh install
tailscale serve --bg --https=443 http://127.0.0.1:4600
```

With the Mac App Store version of Tailscale, the CLI is `/Applications/Tailscale.app/Contents/MacOS/Tailscale`. Use `serve`, never `funnel`: Funnel publishes to the public internet.

## On Windows or Linux

On Windows the app runs inside WSL 2 (Ubuntu), as a systemd user service, with Windows' own Tailscale serving it to your phone. [docs/windows.md](docs/windows.md) walks through it step by step, written so that Claude Code on the PC can do the setup itself: give it that page and it asks you only for the sign-ins and the admin prompt. `scripts/setup.sh` and `scripts/service.sh` work the same there, and the service also installs a keep-alive in the Windows Startup folder so WSL keeps running after its window closes (`scripts/service.sh keepalive on|off`). `scripts/service.sh awake on` stops Windows sleeping while it's plugged in.

On Linux, `scripts/setup.sh` installs a systemd user service and timer instead of the LaunchAgents (it needs systemd for your user: `sudo loginctl enable-linger $USER`).

What's Mac-only: voice set up (`scripts/service.sh voice`, which needs Apple Silicon), so calls use the phone's speech recognition and Kokoro on the CPU, and the sensor half of the stats panel.

## Optional extras

- **Voice calls:** `scripts/service.sh voice` sets up speech on your Mac with Homebrew and uv: Whisper and Parakeet to hear you, Kokoro to speak, and a call engine for real turn taking. About 5 GB of models; Apple Silicon only. Dictation works without it, using the browser's speech recognition.
- **Lid closed:** `scripts/service.sh awake on` keeps the Mac awake while it's on the charger, so the app stays reachable with the lid shut (it asks for your password once; `awake off` undoes it). Nothing runs while the Mac sleeps.
- **Other machines:** an agent can run on another computer, say a laptop, while its chat stays here. See [Other machines](#other-machines).
- **Protected folders:** a background service can't read Desktop, Documents, Downloads or iCloud Drive and fails quietly there. Keep projects somewhere like `~/code`, or give the `node` binary Full Disk Access in System Settings → Privacy & Security.

## Updates

Auto-update checks the repo you cloned from every 5 minutes. When a new release tag (`vX.Y.Z`) appears, it fast-forwards your checkout to it, checks the new build starts, and restarts the app once no agent is running. It waits, touching nothing, while you have uncommitted changes, another branch checked out, or a local `main` that has diverged from the release. Turn it off with `scripts/service.sh auto-update off`.

Releases are made by GitHub Actions on pushes to `main` (`.github/workflows/release.yml`, semantic-release): `feat:` and `fix:` commits tag a new version. If you fork the repo, your fork makes its own releases the same way.

## Settings

All in `.env`. After a change, run `scripts/service.sh restart`.

| Setting | What it does |
| --- | --- |
| `TAILSCALE_USERS` | Tailscale logins let in with no password, comma-separated. |
| `CONTROL_TOKEN` | A login token for `http://127.0.0.1` and for scripts (`npm run token` makes one). |
| `PROJECT_ROOTS` | Folders whose subfolders Add project offers, e.g. `~/code,~/research`. |
| `ANTHROPIC_API_KEY` | Use an API key instead of your Claude Code login. |
| `<NAME>_CLAUDE_CODE_OAUTH_TOKEN` | Another Claude account (e.g. `WORK_…`), from `claude setup-token`. Projects choose their account in Settings. |
| `DEFAULT_PROFILE` | Permission mode for new projects: `auto`, `full`, `edits`, `ask` or `readonly`. |
| `MAX_CONCURRENT_RUNS` | How many agents can work at once (default 3). |
| `MAX_BUDGET_USD` | A cap on one run's estimated spend. |
| `MACHINES` | Other computers agents can run on, over SSH: `Label=user@host`, comma-separated, e.g. `Laptop=me@100.100.1.2`. See [Other machines](#other-machines). |
| `AUTO_COMPACT_PERCENT` | Compact a chat after a turn that leaves its context this full (default 50; 0 is off). |
| `PORT`, `HOST`, `DATA_DIR` | Where it listens (keep `HOST=127.0.0.1`) and where its data lives (`~/.control-centre`). |

Notes for your own agents that shouldn't be in the repo go in `CLAUDE.local.md` at the repo's root. It's gitignored, and Claude Code loads it alongside CLAUDE.md.

## Permission modes

Each project has a default, and you can change it per message with the pill under the message box.

| Mode | What happens |
| --- | --- |
| Auto | The default. Claude Code's classifier runs what it judges safe and asks you only when unsure. |
| Full access | Every edit and command runs with no checks (Claude Code's bypass mode). |
| Edits only | File edits run freely. Commands wait for your approval. |
| Ask me | Every edit and command waits for your approval. |
| Read only | Reads and searches. Edits and commands are removed, nothing prompts. |

Allow rules in your Claude Code settings still apply in Auto, Edits only and Ask me. "Allow for run" adds the rule for that session only and doesn't write to any settings file.

## Signing in to Claude

With `ANTHROPIC_API_KEY` empty, agents use the Claude Code login on the Mac, and the usage meters show your plan's session and weekly use. With a key set, usage is billed to that Console account and the meters hide.

To keep two subscriptions apart (say work and personal), sign the Mac in to one and run `claude setup-token` as the other, then put that token in `.env` as `WORK_CLAUDE_CODE_OAUTH_TOKEN` (any name works; it becomes the account's label). Each project's Settings then has an Account picker, its runs count against that account, and the meters show each account's session and weekly use.

Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) says Pro and Max usage limits assume ordinary, individual use of Claude Code and the Agent SDK, and that products built on the Agent SDK should use API keys. Read it and decide which fits you.

## Other machines

The chats, their history and the app stay on this computer, but each message can run its agent, and so its commands and builds, on another computer: handy when this one is busy. List them in `.env` as `MACHINES=Laptop=me@100.100.1.2` (a label, then what `ssh` connects to; more after commas) and restart (`MACHINE_NAME=Desktop` names the computer the app runs on; otherwise it's "This computer", which reads oddly from a browser on another one). The composer then has a machine picker beside the model, with a dot for whether each answers (checked every 30 s); one that doesn't can't be picked, and a message sent to it anyway fails at once saying it's offline. A chat stays on the machine it last ran on; picking another while the agent works moves the chat when its turn ends.

Each machine needs:

- SSH from this computer with no password prompt (`ssh -o BatchMode=yes user@host true` must work). With Tailscale SSH (`sudo tailscale up --ssh` on the machine), the tailnet policy's default SSH rule uses `"action": "check"`, which asks for a browser sign-in every so often and stalls runs: change it to `"accept"` under Access controls in the admin console. If the machine's MagicDNS name doesn't resolve from here, use its `100.x` address.
- Claude Code signed in. It runs `~/control-centre/node_modules/@anthropic-ai/claude-agent-sdk-<os>-<arch>/claude` if there's a checkout of this repo there (the same version as the SDK here when both are up to date), else `~/.local/bin/claude`, else `claude` on its PATH. It uses its own login: tokens and API keys from here are never sent, so a project on another account counts against that machine's login.
- The project at the same place under its home folder (`~/Projects/app` here is `~/Projects/app` there).

Dictation and calls in a chat that runs on another machine are heard by Whisper on that machine, so its GPU does that work too: run `scripts/service.sh voice` there (or have its `~/.control-centre/whisper.cpp` build and a model in `~/.control-centre/models/whisper`). Without it, they're heard here.

Paths under your home folder are mapped to the machine's home in the agent's folder, arguments and environment. Files attached to a message are copied over first, plots the agent saves come back here after each turn, and a chat that moves takes its Claude Code session file along, so the agent carries on where it left off.

### Keeping machines reachable

A computer that's asleep can't answer: not the one running the app (then the app itself doesn't open), nor a machine a chat runs on. On Linux:

- `sudo loginctl enable-linger $USER` starts the service at boot, not only once you log in at the screen, so the app comes back after a restart or power cut on its own.
- `sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target` stops it sleeping at all (the screen still turns off; `unmask` undoes it). On a laptop that stays shut, also set `HandleLidSwitchExternalPower=ignore` in a file under `/etc/systemd/logind.conf.d/`.

If you'd rather let it sleep, Wake-on-LAN wakes it with a "magic packet" from another device on the same home network:

- On a wired connection: `sudo nmcli connection modify "Wired connection 1" 802-3-ethernet.wake-on-lan magic`, then `sudo nmcli connection up "Wired connection 1"`. Some laptops also need Wake on LAN (or "Power on by PCI-E") turned on in the BIOS.
- On Wi-Fi, if `iw phy` lists "wake up on magic packet" under WoWLAN support: `nmcli connection modify <wifi name> 802-11-wireless.wake-on-wlan magic` (applies from the next reconnect; `sudo iw phy0 wowlan enable magic-packet` turns it on now). Whether it works also depends on the router, so test it.
- To send the packet, a Wake-on-LAN app on your phone (on Android, Wake On Lan by Mike Webb) with the machine's MAC address (`cat /sys/class/net/<interface>/address`) and your network's broadcast address, such as `192.168.1.255`.

The packet only travels within your home network, not over Tailscale, so the phone has to be on your home Wi-Fi to send it. Test it once: put the machine to sleep, send the packet, and see it come back.

## Access and security

- The app listens on `127.0.0.1` only, so nothing on your local network can reach it. Tailscale Serve proxies your tailnet to it over HTTPS.
- Serve tells the app who's connecting (`Tailscale-User-Login`), and only logins in `TAILSCALE_USERS` get in without the token. Requests must come to a `*.ts.net` name, so a web page open on the Mac can't reach the app through localhost.
- An agent can do anything your user account can, within its permission mode, and anyone you let in can start one. Keep it on `serve`, and only list logins you trust.

## Your data

- Projects, chats, uploads, plots, logos and voice models: `~/.control-centre` (or `DATA_DIR`).
- Logs: `~/Library/Logs/control-centre/` (`scripts/service.sh logs` follows them).
- Claude Code's own sessions: `~/.claude`, as with any Claude Code use.

`scripts/service.sh uninstall` removes the LaunchAgents and leaves your data. `tailscale serve reset` removes the Serve mapping.

## Troubleshooting

- `scripts/service.sh status` shows whether the service runs, answers, and which release is live.
- **Blank or "not found" on the phone:** check `tailscale serve status` points at `http://127.0.0.1:4600`, and that the phone is on the same tailnet.
- **Asked for a token on the phone:** your login isn't in `TAILSCALE_USERS`. Add it and restart.
- **Agent fails at once:** run `claude` in a terminal to check you're logged in.
- **After switching Node versions** (nvm), run `scripts/service.sh install` again: the service records the path to `node`.
- **An agent can't see a folder:** see Protected folders above.

## Development

```bash
npm run dev                       # server with reload on :4600, Vite UI with hot reload on :5173
FAKE_AGENT=1 npm run dev:server   # a scripted agent that spends nothing, for UI work
npm run typecheck
```

Agents can change the app from inside it: `scripts/service.sh deploy` typechecks, builds, checks the new build starts, then restarts once no agent is running. `CLAUDE.md` explains how the app works for them (and for you). Commits follow [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`…); `npm install` adds a commit-msg hook that checks them.

```
server/src/
  index.ts        routes, SSE streams, static UI
  runs.ts         run manager: starts agents, maps SDK messages to events, approvals, queues, stop
  brief.ts        what agents are told about their project
  projects.ts     project registry, folder discovery, git status
  auth.ts         Tailscale identity, optional token login and Bearer header
  db.ts           SQLite schema
  usage.ts, models.ts, icons.ts, stats.ts, uploads.ts
  stt.ts, tts.ts, callengine.ts   speech for dictation and calls (server/voice/ holds the Python side)
web/src/
  shell.tsx       sidebar (a drawer on a phone), phone top bar
  pages/          Home, ProjectPage, ProjectSettings, ChatPage, AddProject
  transcript.tsx  a run's events as text, tool steps, approvals, questions and the result
  Composer.tsx    the message box: dictation, images, send or stop, permission mode, model
  Call.tsx, EngineCall.tsx        voice calls
  ChatMenu.tsx    rename and delete chats
scripts/
  setup.sh        first-time setup
  service.sh      launchd install, deploy, updates, voice, awake
```

## API for scripts

Requests from your tailnet devices through the `.ts.net` address need no credentials. Local scripts and tagged devices send `Authorization: Bearer <CONTROL_TOKEN>`. A chat is a first run plus its follow-ups; its id is the first run's id.

```bash
URL=https://your-mac.your-tailnet.ts.net
# Start a chat (returns the run; its chat_id is the chat)
curl -X POST $URL/api/runs -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"projectId":"<id>","prompt":"Summarise what changed this week"}'

# Send a message: joins the running agent at its next step, or starts the chat's next run
curl -X POST $URL/api/chats/<chatId>/messages -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"text":"Now open a PR"}'

# Follow a chat (Server-Sent Events; resume with Last-Event-ID or ?after=<id>)
curl -N -H "Authorization: Bearer $TOKEN" $URL/api/chats/<chatId>/events

# Answer an approval: allow | allow_session | deny, or answer the agent's questions
curl -X POST $URL/api/runs/<runId>/approvals/<approvalId> -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"decision":"allow"}'
#   -d '{"decision":"answer","answers":{"<question text>":"<chosen label>"}}'
```

Also: `GET /api/projects`, `POST /api/projects {path}`, `GET /api/projects/:id` (with its chats), `GET /api/chats/:id`, `PATCH /api/chats/:id {title}`, `DELETE /api/chats/:id`, `POST /api/chats/:id/compact`, `GET /api/runs` (`?projectId=`, `?live=1`), `POST /api/runs/:id/stop`, `GET /api/usage`, `GET /api/models`, `GET /api/stats`. `POST /api/runs` also takes `chatId` (a follow-up), `profile`, `model` and `effort` (`low` to `max`).

Project logos are found in the repo (`branding/*logo*`, `public/favicon.svg`, `public/icon.svg`, `app/icon.svg`, `static/icon.svg`), or put one at `DATA_DIR/icons/<project-name>.svg`, or set a path in the project's settings.
