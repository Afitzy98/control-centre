# Setting up on Windows (WSL)

The control centre runs on Windows inside WSL 2: Ubuntu runs the app as a systemd service, and Windows' own Tailscale puts it on your tailnet for your phone. Everything works except the Mac-only extras: voice calls hear you with the phone's speech recognition and speak with Kokoro on the CPU (no Whisper or call engine), and the stats panel shows CPU, memory, disk and uptime without the Mac's sensors.

This page is written so that **Claude Code on the Windows PC can do the setup**. Give it this:

> Set up the control centre on this PC by following docs/windows.md in <repo URL>. Do every step you can yourself, and tell me exactly what to do for the ones that need me.

A few steps need a person: approving an admin prompt, choosing a Linux password, and signing in to Tailscale, Claude and (for a private repo) GitHub in a browser. Everything else is commands.

## For the agent doing the setup

You're in Claude Code on Windows. Your Bash tool is Git Bash, so:

- Run commands inside Ubuntu as `wsl -d Ubuntu -- bash -lc '<commands>'` (as the Linux user) or `wsl -d Ubuntu -u root -- bash -lc '<commands>'` (as root, with no password needed).
- Put `MSYS_NO_PATHCONV=1` in front of any `wsl` command, so Git Bash doesn't rewrite Linux paths like `/etc/wsl.conf` into Windows ones.
- Don't run the control centre's scripts as root. Only the package installs below are run as root.
- Keep everything inside Ubuntu's own disk (`~/…`), never under `/mnt/c`, which is many times slower from WSL.
- If the distro has another name (`wsl -l -v` lists them), use that instead of `Ubuntu` throughout.

Check each step's result before going on, and stop to ask the user when a step says so.

### 1. WSL 2 and Ubuntu

```bash
wsl -l -v
```

If there's no Ubuntu with VERSION 2, **ask the user** to open PowerShell as Administrator and run `wsl --install -d Ubuntu`, restart Windows if it asks, then open Ubuntu from the Start menu once and choose a Linux username and password. Wait until they've done that, then check again.

### 2. systemd

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- ps -p 1 -o comm=
```

It should print `systemd`. If not, turn it on and restart the distro:

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -u root -- sh -c 'grep -q "^systemd=true" /etc/wsl.conf 2>/dev/null || printf "\n[boot]\nsystemd=true\n" >> /etc/wsl.conf'
wsl --terminate Ubuntu
```

Then start the Linux user's systemd now and at every boot (`<user>` is the name from `wsl -d Ubuntu -- whoami`):

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -u root -- loginctl enable-linger <user>
```

### 3. Packages: git, curl, Node.js 22, GitHub CLI

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -u root -- bash -lc 'apt-get update && apt-get install -y git curl ca-certificates && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs && (apt-get install -y gh || true)'
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- bash -lc 'node -v && git --version'
```

Node must be 22.13 or newer. `gh` is optional: it lets Tasks use a repo's GitHub issues.

### 4. Claude Code inside Ubuntu

Agents run inside Ubuntu, so they need a Claude login there. A login in Windows' Claude Code doesn't count.

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- bash -lc 'curl -fsSL https://claude.ai/install.sh | bash'
```

Then **ask the user** to open Ubuntu from the Start menu, run `claude`, log in with their Claude account (copy the link into a Windows browser if none opens), and type `/exit`. Check:

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- bash -lc 'test -f ~/.claude/.credentials.json && echo logged in'
```

If they'd rather not log in inside Ubuntu, they can run `claude setup-token` in Windows' Claude Code and give you the token. Put it in the app's `.env` as `CLAUDE_CODE_OAUTH_TOKEN=<token>` after step 6, before step 7.

### 5. Tailscale on Windows

The phone reaches the app over Tailscale. Install it on Windows, not in Ubuntu:

```bash
winget install --id Tailscale.Tailscale -e --accept-source-agreements --accept-package-agreements
```

**Ask the user** to approve the admin prompt, sign in from Tailscale's icon in the taskbar, and install Tailscale on their phone, signed in to the same account. Check:

```bash
"/c/Program Files/Tailscale/tailscale.exe" status
```

### 6. Get the app

If the repo is private, **ask the user** to open Ubuntu and run `gh auth login` (GitHub.com, HTTPS, log in with a web browser), then `gh auth setup-git`. Then:

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- bash -lc 'git clone <repo URL> ~/control-centre && mkdir -p ~/code'
```

### 7. Run setup

`TAILSCALE_USERS` is the Tailscale login that gets in with no password (the `tailscale.exe status` output shows it, or ask). `PROJECT_ROOTS` are the folders inside Ubuntu that hold their projects.

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- bash -lc 'cd ~/control-centre && TAILSCALE_USERS=<their tailscale login> PROJECT_ROOTS=~/code scripts/setup.sh --yes'
```

This checks everything above, writes `.env`, installs dependencies, builds, and installs:

- a systemd user service that runs the app and restarts it if it stops
- an auto-updater that deploys new releases every 5 minutes
- a keep-alive in the Windows Startup folder (`control-centre-wsl.vbs`), so WSL keeps running after its window closes and starts when you log in to Windows
- `tailscale serve`, so the app is at `https://<pc-name>.<tailnet>.ts.net` on the tailnet only

If it ends with a ✗, fix that item and run it again; it's safe to repeat. If Tailscale Serve says HTTPS certificates are off, **ask the user** to turn them on in the Tailscale admin console (DNS → HTTPS Certificates), then run setup again.

### 8. Check it works

```bash
MSYS_NO_PATHCONV=1 wsl -d Ubuntu -- bash -lc 'cd ~/control-centre && scripts/service.sh status'
curl.exe -s http://127.0.0.1:4600/api/health
```

Then tell the user to open the `https://….ts.net` address that setup printed on their phone, and use Share → Add to Home Screen (iPhone) or Add to Home screen (Android). On the PC, `http://127.0.0.1:4600` works in a browser too, with `CONTROL_TOKEN` from `~/control-centre/.env` as the login.

### 9. Optional

- **Never sleep on mains power:** `scripts/service.sh awake on` sets Windows' power plan so the PC doesn't sleep while it's plugged in, even with the lid closed (`awake off` puts it back). Nothing runs while Windows sleeps.
- **Projects:** clone them into `~/code` inside Ubuntu. Windows can see them in File Explorer under Linux → Ubuntu → home → <user> → code, and VS Code opens them with the WSL extension.

## Day to day

From an Ubuntu terminal, in `~/control-centre`:

| Command | What it does |
| --- | --- |
| `scripts/service.sh status` | Is it running, and is auto-update and the keep-alive on |
| `scripts/service.sh logs` | Follow the logs |
| `scripts/service.sh restart` | Rebuild and restart, after changing `.env` |
| `scripts/service.sh keepalive on` / `off` | Keep WSL running in the background, or not |
| `scripts/service.sh uninstall` | Remove the service, updater and keep-alive (your data stays in `~/.control-centre`) |

## Troubleshooting

- **The phone can't reach it:** in PowerShell, `tailscale serve status` should show the address proxying to `http://127.0.0.1:4600`, and `curl.exe http://127.0.0.1:4600/api/health` should answer. If the second fails while `scripts/service.sh status` inside Ubuntu says it's running, Windows isn't reaching WSL's localhost: make sure `%UserProfile%\.wslconfig` doesn't set `localhostForwarding=false`, then run `wsl --shutdown` and open Ubuntu again.
- **It stops when you close the Ubuntu window:** `scripts/service.sh keepalive on`, then check `control-centre-wsl.vbs` is in the Windows Startup folder (`shell:startup` in the Run box).
- **"systemd isn't running":** do step 2, then open Ubuntu again.
- **Agents say they aren't logged in:** do step 4 again, then `scripts/service.sh restart`.
