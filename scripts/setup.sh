#!/usr/bin/env bash
# First-time setup on a Mac, on Linux, or in WSL on Windows: checks what the control centre
# needs, writes .env, builds and installs the service, and puts it on your tailnet with
# Tailscale Serve. Safe to run again: it keeps an existing .env and doesn't replace a Tailscale
# Serve setup you already have.
#
#   scripts/setup.sh         asks before each step that changes something
#   scripts/setup.sh --yes   takes the defaults without asking
#
# Without a terminal (and without --yes) it takes the default answers but changes nothing
# outside this folder: no service, no Tailscale Serve. TAILSCALE_USERS and PROJECT_ROOTS in the
# environment set those answers' defaults, for an agent running it with --yes.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$APP_DIR/.env"
YES=0
[[ "${1:-}" == "--yes" || "${1:-}" == "-y" ]] && YES=1

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }

# ask "Question" default: prints the answer (the prompt itself goes to stderr).
ask() {
  local answer
  if ((YES)) || [[ ! -t 0 ]]; then
    echo "${2:-}"
    return
  fi
  read -r -p "  $1${2:+ [$2]} " answer
  echo "${answer:-${2:-}}"
}
confirm() {
  ((YES)) && return 0
  [[ -t 0 ]] || return 1
  [[ "$(ask "$1 (Y/n)" Y)" =~ ^[Yy] ]]
}

# Sets KEY=value in .env, replacing the line if it's there.
set_env() {
  KEY="$1" VALUE="$2" FILE="$ENV_FILE" node -e '
    const fs = require("fs");
    const { KEY, VALUE, FILE } = process.env;
    const lines = fs.readFileSync(FILE, "utf8").split("\n");
    const i = lines.findIndex((l) => l.startsWith(KEY + "="));
    if (i >= 0) lines[i] = `${KEY}=${VALUE}`;
    else lines.push(`${KEY}=${VALUE}`);
    fs.writeFileSync(FILE, lines.join("\n"), { mode: 0o600 });
  '
}

env_value() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '[:space:]'; }

case "$(uname)" in
  Darwin) PLATFORM=mac ;;
  Linux) PLATFORM=linux ;;
  *) PLATFORM=other ;;
esac
WSL=0
[[ $PLATFORM == linux ]] && grep -qi microsoft /proc/version 2>/dev/null && WSL=1
if ((WSL)); then MACHINE="PC"; elif [[ $PLATFORM == mac ]]; then MACHINE="Mac"; else MACHINE="computer"; fi
# The user's own systemd, even from a shell that doesn't say where it listens (see service.sh).
if [[ $PLATFORM == linux && -S "/run/user/$(id -u)/bus" ]]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u)/bus"
fi

# In WSL, Tailscale is Windows' own (WSL's localhost reaches Windows' and back), so the phone
# sees one device and Serve's https address is the PC's.
tailscale_cli() {
  if ((WSL)); then
    if command -v tailscale.exe >/dev/null; then
      echo tailscale.exe
      return
    elif [[ -x "/mnt/c/Program Files/Tailscale/tailscale.exe" ]]; then
      echo "/mnt/c/Program Files/Tailscale/tailscale.exe"
      return
    fi
  fi
  if command -v tailscale >/dev/null; then
    echo tailscale
  elif [[ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
    echo /Applications/Tailscale.app/Contents/MacOS/Tailscale
  fi
}

# One field of `tailscale status --json`: login, dns or state.
tailscale_field() {
  local ts
  ts="$(tailscale_cli)"
  [[ -n "$ts" ]] || return 0
  "$ts" status --json 2>/dev/null | FIELD="$1" node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const j = JSON.parse(s);
        const v = { login: j.User?.[j.Self?.UserID]?.LoginName, dns: j.Self?.DNSName?.replace(/\.$/, ""), state: j.BackendState }[process.env.FIELD];
        if (v) console.log(v);
      } catch {}
    });
  ' || true
}

cd "$APP_DIR"

# --- 1. What's needed ------------------------------------------------------------------
bold "Checking this $MACHINE"
missing=0

case $PLATFORM in
  mac)
    ok "macOS $(sw_vers -productVersion)"
    [[ "$(uname -m)" == "arm64" ]] && ok "Apple Silicon" || note "Intel Mac: everything works except voice calls, which need Apple Silicon."
    ;;
  linux)
    if ((WSL)); then ok "WSL on Windows (${WSL_DISTRO_NAME:-Linux})"; else ok "Linux"; fi
    note "Voice calls use the phone's speech recognition here; the Mac-only parts (Whisper, the call engine) aren't available."
    if [[ "$APP_DIR" == /mnt/* ]]; then
      bad "This checkout is on a Windows drive ($APP_DIR), which is slow from WSL and confuses file watching."
      note "Clone it inside WSL instead: git clone <repo> ~/control-centre"
      missing=1
    fi
    if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
      ok "systemd"
    else
      bad "systemd isn't running for $(id -un), and the service needs it."
      if [[ -d /run/systemd/system ]]; then
        note "systemd runs, but not for $(id -un). Start it for them, at boot as well, then run this again:"
        note "  sudo loginctl enable-linger $(id -un)"
        ((WSL)) && note "  (or from Windows, no password: wsl -d ${WSL_DISTRO_NAME:-Ubuntu} -u root -- loginctl enable-linger $(id -un))"
      elif ((WSL)); then
        note "From Windows (PowerShell), turn it on and restart this distro, then run this again:"
        note "  wsl -d ${WSL_DISTRO_NAME:-Ubuntu} -u root -- sh -c 'printf \"[boot]\\nsystemd=true\\n\" >> /etc/wsl.conf'"
        note "  wsl --terminate ${WSL_DISTRO_NAME:-Ubuntu}"
      fi
      missing=1
    fi
    command -v curl >/dev/null && ok "curl" || { bad "curl is needed: sudo apt install curl"; missing=1; }
    ;;
  *)
    bad "This runs on macOS, Linux, or WSL on Windows."
    exit 1
    ;;
esac

if command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'; then
  ok "Node $(node -v)"
else
  bad "Node.js 22.13 or newer is needed$(command -v node >/dev/null && echo " (found $(node -v))")."
  if [[ $PLATFORM == mac ]]; then
    note "Install it with Homebrew (brew install node) or nvm (nvm install 22), then run this again."
  else
    note "Install it with NodeSource, then run this again:"
    note "  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt install -y nodejs"
  fi
  missing=1
fi

if command -v git >/dev/null; then ok "git"
elif [[ $PLATFORM == mac ]]; then bad "git is needed: run xcode-select --install"; missing=1
else bad "git is needed: sudo apt install git"; missing=1; fi

command -v gh >/dev/null && ok "GitHub CLI (gh)" || note "Optional: the GitHub CLI (gh) lets Tasks use a repo's GitHub issues."

if [[ -n "${ANTHROPIC_API_KEY:-}$(env_value ANTHROPIC_API_KEY)" ]]; then
  ok "Anthropic API key"
elif [[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}$(env_value CLAUDE_CODE_OAUTH_TOKEN)" ]]; then
  ok "Claude login token (CLAUDE_CODE_OAUTH_TOKEN)"
elif { [[ $PLATFORM == mac ]] && security find-generic-password -s "Claude Code-credentials" >/dev/null 2>&1; } || [[ -f "$HOME/.claude/.credentials.json" ]]; then
  ok "Claude Code login"
else
  bad "No Claude login found. Agents run with your Claude Code login (or an API key in .env)."
  note "Install Claude Code:  curl -fsSL https://claude.ai/install.sh | bash"
  note "then run  claude  once and log in, and run this again."
  ((WSL)) && note "(In WSL, inside this distro: a login in Windows' own Claude Code doesn't count here.)"
  missing=1
fi

TS_STATE="$(tailscale_field state)"
if [[ "$TS_STATE" == "Running" ]]; then
  ok "Tailscale, signed in as $(tailscale_field login)"
elif [[ -n "$(tailscale_cli)" ]]; then
  bad "Tailscale is installed but not connected. Open it and sign in, then run this again."
  missing=1
else
  bad "Tailscale isn't installed. It's how your phone reaches the app, privately."
  if ((WSL)); then
    note "Install it on Windows, not in WSL (winget install Tailscale.Tailscale, or https://tailscale.com/download),"
    note "and on your phone, sign in to both, then run this again."
  else
    note "Get it from https://tailscale.com/download (on this $MACHINE and your phone), sign in, then run this again."
  fi
  missing=1
fi

if ((missing)); then
  echo
  echo "Fix the items marked ✗ above, then run scripts/setup.sh again."
  exit 1
fi

# --- 2. Settings (.env) -----------------------------------------------------------------
bold "Settings"
if [[ -f "$ENV_FILE" ]]; then
  ok "Keeping your existing .env"
else
  cp .env.example "$ENV_FILE"
  chmod 600 "$ENV_FILE"

  login="$(ask "Tailscale login allowed in without a password:" "${TAILSCALE_USERS:-$(tailscale_field login)}")"
  set_env TAILSCALE_USERS "$login"

  # A token too, so http://127.0.0.1 on this machine and scripts can log in.
  set_env CONTROL_TOKEN "$(node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')"

  guess=""
  for d in code projects dev src Developer GitHub github repos programming work; do
    [[ -d "$HOME/$d" ]] && guess="${guess:+$guess,}~/$d"
  done
  roots="$(ask "Folders your projects are in (comma-separated; Add project lists what's inside):" "${PROJECT_ROOTS:-${guess:-~/code}}")"
  set_env PROJECT_ROOTS "$roots"
  ok "Wrote .env (you can change it any time, then run scripts/service.sh restart)"
fi

# --- 3. Build and run as a service ------------------------------------------------------
bold "Service"
if [[ $PLATFORM == mac ]]; then
  note "Installs dependencies, builds, and adds a LaunchAgent that starts the app at login and restarts it"
else
  note "Installs dependencies, builds, and adds a systemd user service that starts the app and restarts it"
fi
note "if it stops. It also checks for new releases of this repo every 5 minutes and deploys them."
((WSL)) && note "In WSL it also keeps WSL running in the background, started when you log in to Windows."
if confirm "Build and install the service now?"; then
  scripts/service.sh install
  ok "Installed"
else
  note "Skipped. Run scripts/service.sh install when you're ready."
fi

# --- 4. Reach it from your phone --------------------------------------------------------
bold "Tailscale Serve"
PORT="$(env_value PORT)"
PORT="${PORT:-4600}"
TS="$(tailscale_cli)"
DNS="$(tailscale_field dns)"
if "$TS" serve status 2>/dev/null | grep -q "127.0.0.1:$PORT"; then
  ok "Already serving the app"
elif "$TS" serve status 2>/dev/null | grep -q "https://"; then
  note "Tailscale Serve already serves something else on this $MACHINE, so it's left alone. Add the app with:"
  note "  $TS serve --bg --https=443 http://127.0.0.1:$PORT"
elif confirm "Serve the app to your tailnet over HTTPS (tailnet only, never the internet)?"; then
  "$TS" serve --bg --https=443 "http://127.0.0.1:$PORT" >/dev/null && ok "Serving" ||
    note "That didn't work. Tailscale may ask you to turn on HTTPS certificates for your tailnet first; then run this again."
fi

# --- Done -------------------------------------------------------------------------------
bold "Done"
[[ -n "$DNS" ]] && echo "  Open https://$DNS on your phone, then Share → Add to Home Screen."
echo "  On this $MACHINE: http://127.0.0.1:$PORT (log in with CONTROL_TOKEN from .env)."
if [[ $PLATFORM == mac ]]; then
  echo
  echo "  Optional:"
  echo "    scripts/service.sh voice      voice calls with natural speech, made on this Mac (Apple Silicon, ~5 GB)"
  echo "    scripts/service.sh awake on   keep serving with the lid closed while on the charger"
  echo "  Keep projects outside Desktop, Documents and Downloads, or give node Full Disk Access (see README)."
elif ((WSL)); then
  echo
  echo "  Optional:"
  echo "    scripts/service.sh awake on   stop Windows sleeping on mains power, even with the lid closed"
  echo "  Keep projects inside WSL (~/code), not on C: under /mnt/c, which is many times slower from here."
fi
