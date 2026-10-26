#!/usr/bin/env bash
# First-time setup on a Mac: checks what the control centre needs, writes .env, builds and
# installs the service, and puts it on your tailnet with Tailscale Serve. Safe to run again:
# it keeps an existing .env and doesn't replace a Tailscale Serve setup you already have.
#
#   scripts/setup.sh         asks before each step that changes something
#   scripts/setup.sh --yes   takes the defaults without asking
#
# Without a terminal (and without --yes) it takes the default answers but changes nothing
# outside this folder: no service, no Tailscale Serve.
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

tailscale_cli() {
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
bold "Checking this Mac"
missing=0

if [[ "$(uname)" == "Darwin" ]]; then ok "macOS $(sw_vers -productVersion)"; else
  bad "This runs on macOS only (it installs a LaunchAgent)."
  exit 1
fi
[[ "$(uname -m)" == "arm64" ]] && ok "Apple Silicon" || note "Intel Mac: everything works except voice calls, which need Apple Silicon."

if command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'; then
  ok "Node $(node -v)"
else
  bad "Node.js 22.13 or newer is needed$(command -v node >/dev/null && echo " (found $(node -v))")."
  note "Install it with Homebrew (brew install node) or nvm (nvm install 22), then run this again."
  missing=1
fi

command -v git >/dev/null && ok "git" || { bad "git is needed: run xcode-select --install"; missing=1; }

if [[ -n "${ANTHROPIC_API_KEY:-}$(env_value ANTHROPIC_API_KEY)" ]]; then
  ok "Anthropic API key"
elif security find-generic-password -s "Claude Code-credentials" >/dev/null 2>&1 || [[ -f "$HOME/.claude/.credentials.json" ]]; then
  ok "Claude Code login"
else
  bad "No Claude login found. Agents run with your Claude Code login (or an API key in .env)."
  note "Install Claude Code:  curl -fsSL https://claude.ai/install.sh | bash"
  note "then run  claude  once and log in, and run this again."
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
  note "Get it from https://tailscale.com/download (on this Mac and your phone), sign in, then run this again."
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

  login="$(ask "Tailscale login allowed in without a password:" "$(tailscale_field login)")"
  set_env TAILSCALE_USERS "$login"

  # A token too, so http://127.0.0.1 on this Mac and scripts can log in.
  set_env CONTROL_TOKEN "$(node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')"

  guess=""
  for d in code projects dev src Developer GitHub github repos programming work; do
    [[ -d "$HOME/$d" ]] && guess="${guess:+$guess,}~/$d"
  done
  roots="$(ask "Folders your projects are in (comma-separated; Add project lists what's inside):" "${guess:-~/code}")"
  set_env PROJECT_ROOTS "$roots"
  ok "Wrote .env (you can change it any time, then run scripts/service.sh restart)"
fi

# --- 3. Build and run as a service ------------------------------------------------------
bold "Service"
note "Installs dependencies, builds, and adds a LaunchAgent that starts the app at login and restarts it"
note "if it stops. It also checks for new releases of this repo every 5 minutes and deploys them."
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
  note "Tailscale Serve already serves something else on this Mac, so it's left alone. Add the app with:"
  note "  $TS serve --bg --https=443 http://127.0.0.1:$PORT"
elif confirm "Serve the app to your tailnet over HTTPS (tailnet only, never the internet)?"; then
  "$TS" serve --bg --https=443 "http://127.0.0.1:$PORT" >/dev/null && ok "Serving" ||
    note "That didn't work. Tailscale may ask you to turn on HTTPS certificates for your tailnet first; then run this again."
fi

# --- Done -------------------------------------------------------------------------------
bold "Done"
[[ -n "$DNS" ]] && echo "  Open https://$DNS on your phone, then Share → Add to Home Screen."
echo "  On this Mac: http://127.0.0.1:$PORT (log in with CONTROL_TOKEN from .env)."
echo
echo "  Optional:"
echo "    scripts/service.sh voice      voice calls with natural speech, made on this Mac (Apple Silicon, ~5 GB)"
echo "    scripts/service.sh awake on   keep serving with the lid closed while on the charger"
echo "  Keep projects outside Desktop, Documents and Downloads, or give node Full Disk Access (see README)."
