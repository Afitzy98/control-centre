#!/usr/bin/env bash
# Runs the control centre as a macOS LaunchAgent: starts at login, restarts if it crashes.
#
#   scripts/service.sh install    build and (re)install the service
#   scripts/service.sh uninstall  stop and remove it
#   scripts/service.sh restart    restart after pulling changes (rebuilds first)
#   scripts/service.sh deploy     build, smoke-test, then restart once no agent is running
#                                 (the safe way for an agent to ship changes to this app)
#   scripts/service.sh update     deploy the newest release tag from GitHub, if it isn't live yet
#   scripts/service.sh auto-update on|off
#                                 check for new releases every 5 minutes and deploy them
#   scripts/service.sh awake on|off|status
#                                 keep the Mac awake with the lid closed while it's on the
#                                 charger, so the control centre stays reachable (asks for
#                                 your password once: changing sleep needs admin rights)
#   scripts/service.sh voice      set up voice calls' speech on this Mac: Whisper (whisper.cpp
#                                 and its turbo model) and Parakeet to hear you, Kokoro on the
#                                 GPU (MLX) to speak
#   scripts/service.sh status     is it running, and does it answer
#   scripts/service.sh logs       follow the logs
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.$(id -un).control-centre"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UPDATER_LABEL="$LABEL.updater"
UPDATER_PLIST="$HOME/Library/LaunchAgents/$UPDATER_LABEL.plist"
LOG_DIR="$HOME/Library/Logs/control-centre"
DOMAIN="gui/$(id -u)"

port() {
  local p
  p="$(grep -E '^PORT=' "$APP_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
  echo "${p:-4600}"
}

data_dir() {
  local d
  d="$(grep -E '^DATA_DIR=' "$APP_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
  d="${d:-~/.control-centre}"
  echo "${d/#\~/$HOME}"
}

# Start the fresh build on a spare port with a throwaway database and check it answers,
# so a build that crashes on start never replaces the running service.
smoke_test() {
  local p tmp pid ok=1
  p=$(( $(port) + 99 ))
  tmp="$(mktemp -d)"
  # exec, so $! is node itself: killing a subshell around it would leave node holding the port,
  # and every later deploy would fail to start on it.
  (cd "$APP_DIR" && PORT=$p HOST=127.0.0.1 DATA_DIR="$tmp" \
    exec node --disable-warning=ExperimentalWarning dist/server/index.js >"$tmp/log" 2>&1) &
  pid=$!
  for _ in $(seq 1 15); do
    if curl -fsS "http://127.0.0.1:$p/api/health" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$p/" >/dev/null 2>&1; then
      ok=0; break
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  if [[ $ok -ne 0 ]]; then
    echo "The new build did not start. Its output:"
    cat "$tmp/log"
  fi
  rm -rf "$tmp"
  return $ok
}

# Ask the running service to restart onto the new build once no agent is running, then say
# honestly what it's waiting for. The service lists the runs it waits on in restart-waiting
# (run id, project, title, "background"); an agent's own run is named by CONTROL_CENTRE_RUN_ID.
request_restart() {
  local dir own others=() mine=0 id project title background
  dir="$(data_dir)"
  own="${CONTROL_CENTRE_RUN_ID:-}"
  mkdir -p "$dir"
  rm -f "$dir/restart-waiting"
  touch "$dir/restart-requested"
  for _ in $(seq 1 8); do
    [[ -f "$dir/restart-waiting" || ! -f "$dir/restart-requested" ]] && break
    sleep 1
  done
  if [[ ! -f "$dir/restart-requested" ]]; then
    echo "Build passed. No agent was running, so the service is restarting onto it now."
    return
  fi
  if [[ ! -f "$dir/restart-waiting" ]]; then
    echo "Build passed. The service hasn't answered the restart request yet; it restarts once no agent is running."
    return
  fi
  while IFS=$'\t' read -r id project title background; do
    [[ -n "$id" ]] || continue
    if [[ "$id" == "$own" ]]; then mine=1; continue; fi
    others+=("$project: “$title”${background:+ (waiting on background work)}")
  done < "$dir/restart-waiting"
  if [[ ${#others[@]} -eq 0 ]]; then
    echo "Build passed. The service restarts onto it when this agent's run ends. It isn't live yet."
    return
  fi
  echo "Build passed, but it isn't live yet. The restart is waiting on ${#others[@]} other agent run(s)$([[ $mine -eq 1 ]] && echo " as well as this one"):"
  printf '  - %s\n' "${others[@]}"
  echo "It applies when they finish, or use Restart now in the app's update banner."
}

check_prereqs() {
  [[ "$(uname)" == "Darwin" ]] || { echo "This script is for macOS (launchd)."; exit 1; }
  command -v node >/dev/null || { echo "Node.js not found on PATH."; exit 1; }
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
    || { echo "Node 22.13 or newer is required (found $(node -v))."; exit 1; }
  [[ -f "$APP_DIR/.env" ]] || { echo "Missing .env. Copy .env.example to .env and set TAILSCALE_USERS or CONTROL_TOKEN."; exit 1; }
  grep -qE '^(CONTROL_TOKEN|TAILSCALE_USERS)=.+' "$APP_DIR/.env" || { echo "Set TAILSCALE_USERS or CONTROL_TOKEN in .env first."; exit 1; }
}

build() {
  echo "Installing dependencies and building…"
  (cd "$APP_DIR" && npm install --no-fund --no-audit && npm run build)
}

write_plist() {
  local node_bin
  node_bin="$(command -v node)"
  mkdir -p "$LOG_DIR" "$(dirname "$PLIST")"
  # PATH is captured from this shell so agents' Bash commands find git, brew tools, etc.
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_bin</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>$APP_DIR/dist/server/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>$APP_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$LOG_DIR/out.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/err.log</string>
</dict>
</plist>
EOF
}

# A second LaunchAgent that runs `update` every 5 minutes.
write_updater_plist() {
  mkdir -p "$LOG_DIR" "$(dirname "$UPDATER_PLIST")"
  cat > "$UPDATER_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$UPDATER_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$APP_DIR/scripts/service.sh</string>
    <string>update</string>
  </array>
  <key>WorkingDirectory</key><string>$APP_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG_DIR/updater.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/updater.log</string>
</dict>
</plist>
EOF
}

auto_update_on() {
  launchctl bootout "$DOMAIN/$UPDATER_LABEL" 2>/dev/null || true
  write_updater_plist
  launchctl bootstrap "$DOMAIN" "$UPDATER_PLIST"
  launchctl enable "$DOMAIN/$UPDATER_LABEL"
  echo "Auto-update is on: new releases are deployed within 5 minutes. Log: $LOG_DIR/updater.log"
}

auto_update_off() {
  launchctl bootout "$DOMAIN/$UPDATER_LABEL" 2>/dev/null || true
  rm -f "$UPDATER_PLIST"
  echo "Auto-update is off."
}

# Lid closed, still a server: a small root LaunchDaemon turns system sleep off while the Mac is
# on the charger and back on when it's on battery, so it never stays awake in a bag. The loop
# lives inside the root-owned plist rather than in a script here, so nothing you can edit
# without your password runs as root.
AWAKE_LABEL="com.$(id -un).control-centre.awake"
AWAKE_PLIST="/Library/LaunchDaemons/$AWAKE_LABEL.plist"
AWAKE_LOOP='trap "pmset -a disablesleep 0; exit 0" TERM INT
last=""
while :; do
  if pmset -g ps | head -1 | grep -q "AC Power"; then want=1; else want=0; fi
  if [ "$want" != "$last" ]; then
    pmset -a disablesleep "$want"
    [ "$want" = 1 ] && echo "$(date "+%F %T") On the charger: staying awake with the lid closed." || echo "$(date "+%F %T") On battery: sleeping as usual."
    last="$want"
  fi
  sleep 15 & wait $!
done'

awake_on() {
  echo "This asks for your Mac password once: changing sleep settings needs admin rights."
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AWAKE_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>$(printf '%s' "$AWAKE_LOOP" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Library/Logs/control-centre-awake.log</string>
  <key>StandardErrorPath</key><string>/Library/Logs/control-centre-awake.log</string>
</dict>
</plist>
PLIST
  sudo launchctl bootout "system/$AWAKE_LABEL" 2>/dev/null || true
  sudo install -m 644 -o root -g wheel "$tmp" "$AWAKE_PLIST"
  rm -f "$tmp"
  sudo launchctl bootstrap system "$AWAKE_PLIST"
  # Never sleep on its own while plugged in either (the screen can still turn off).
  sudo pmset -c sleep 0
  sleep 1
  awake_status
}

awake_off() {
  sudo launchctl bootout "system/$AWAKE_LABEL" 2>/dev/null || true
  sudo rm -f "$AWAKE_PLIST"
  sudo pmset -a disablesleep 0
  echo "Off: the Mac sleeps when you close the lid again."
}

awake_status() {
  if [[ -f "$AWAKE_PLIST" ]]; then echo "Lid-closed awake: on (only while on the charger)."; else echo "Lid-closed awake: off."; fi
  if pmset -g | grep -q 'SleepDisabled[[:space:]]*1'; then echo "Right now: sleep is off, so closing the lid keeps it running."; else echo "Right now: closing the lid puts it to sleep."; fi
  pmset -g ps | head -1 | sed 's/^Now drawing from /Power: /'
}

# Voice calls hear you with Whisper and answer with Kokoro, both on the Mac's GPU. Without this,
# calls still work, with the phone's speech recognition and Kokoro on the CPU.
voice_setup() {
  local data model venv
  data="$(data_dir)"
  model="$data/models/whisper/ggml-large-v3-turbo-q5_0.bin"
  venv="$data/voice-venv"
  command -v brew >/dev/null || { echo "Needs Homebrew: https://brew.sh"; exit 1; }
  command -v whisper-server >/dev/null || brew install whisper-cpp
  if [[ ! -f "$model" ]]; then
    echo "Downloading the Whisper model (about 550 MB)…"
    mkdir -p "$(dirname "$model")"
    curl -fL --progress-bar -o "$model.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
    mv "$model.part" "$model"
  fi
  command -v uv >/dev/null || brew install uv
  [[ -x "$venv/bin/python" ]] || uv venv -q --python 3.12 "$venv"
  VIRTUAL_ENV="$venv" uv pip install -q mlx-audio "misaki[en]"
  # The call engine (server/voice/call_engine.py): WebRTC calls with real turn taking.
  VIRTUAL_ENV="$venv" uv pip install -q "pipecat-ai[silero,webrtc,local-smart-turn-v3]" fastapi aiohttp
  echo "Loading Kokoro once (downloads its voices the first time)…"
  echo '{"id":1,"text":"Ready.","voice":"af_heart"}' |
    HF_HOME="$data/models/hf" VIRTUAL_ENV="$venv" PATH="$venv/bin:$PATH" "$venv/bin/python" "$APP_DIR/server/voice/kokoro_mlx.py" >/dev/null
  echo "Downloading Parakeet, which calls hear you with (about 2.4 GB)…"
  HF_HOME="$data/models/hf" "$venv/bin/python" -I -c 'from huggingface_hub import snapshot_download; snapshot_download("mlx-community/parakeet-tdt-0.6b-v2")' >/dev/null
  echo "Downloading Pocket TTS, on trial as another voice for calls (about 250 MB)…"
  HF_HOME="$data/models/hf" "$venv/bin/python" -I -c 'from huggingface_hub import snapshot_download; snapshot_download("mlx-community/pocket-tts")' >/dev/null
  echo "Downloading Qwen3-TTS, on trial as another voice for calls (about 1.8 GB)…"
  HF_HOME="$data/models/hf" "$venv/bin/python" -I -c 'from huggingface_hub import snapshot_download; snapshot_download("mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16")' >/dev/null
  echo "Voice is set up: calls connect over WebRTC to the call engine, which hears you with Parakeet and speaks with Kokoro on the GPU."
}

say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

# Deploy the newest v* tag if it isn't live yet. Never touches uncommitted work: if main has
# local changes, is on another branch, or has diverged from the release, it waits and retries.
update() {
  local state tag deployed failed branch
  state="$(data_dir)"
  mkdir -p "$state"
  cd "$APP_DIR"
  git fetch --quiet --tags origin || { say "Couldn't fetch from origin."; return 1; }
  tag="$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)"
  [[ -n "$tag" ]] || { say "No releases yet."; return 0; }
  deployed="$(cat "$state/deployed-release" 2>/dev/null || true)"
  failed="$(cat "$state/failed-release" 2>/dev/null || true)"
  [[ "$tag" != "$deployed" ]] || return 0
  [[ "$tag" != "$failed" ]] || return 0
  branch="$(git symbolic-ref --short -q HEAD || true)"
  [[ "$branch" == "main" ]] || { say "$tag is out, but the checkout is on '${branch:-detached}', not main. Waiting."; return 0; }
  [[ -z "$(git status --porcelain --untracked-files=no)" ]] || { say "$tag is out, but main has uncommitted changes. Waiting."; return 0; }
  if git merge-base --is-ancestor HEAD "$tag"; then
    git merge --ff-only --quiet "$tag"
  elif ! git merge-base --is-ancestor "$tag" HEAD; then
    say "$tag is out, but local main has diverged from it. Waiting."
    return 0
  fi
  say "Deploying $tag ($(git rev-parse --short HEAD))…"
  if bash "$APP_DIR/scripts/service.sh" deploy; then
    echo "$tag" > "$state/deployed-release"
    rm -f "$state/failed-release"
    say "Deployed $tag."
  else
    echo "$tag" > "$state/failed-release"
    say "Deploying $tag failed. Skipping it until a newer release."
    return 1
  fi
}

unload() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
}

load() {
  launchctl bootstrap "$DOMAIN" "$PLIST"
  launchctl enable "$DOMAIN/$LABEL"
}

health() {
  local p; p="$(port)"
  for _ in $(seq 1 15); do
    if curl -fsS "http://127.0.0.1:$p/api/health" >/dev/null 2>&1; then
      echo "Running on http://127.0.0.1:$p"
      return 0
    fi
    sleep 1
  done
  echo "The service did not answer on port $p. Last error log lines:"
  tail -n 20 "$LOG_DIR/err.log" 2>/dev/null || true
  return 1
}

case "${1:-}" in
  install)
    check_prereqs
    build
    unload
    write_plist
    load
    health
    auto_update_on
    cat <<EOF

Next, make it reachable from your phone over Tailscale (tailnet only, HTTPS):
  tailscale serve --bg --https=443 http://127.0.0.1:$(port)
Then open the https://<this-mac>.<your-tailnet>.ts.net address it prints.
EOF
    ;;
  uninstall)
    auto_update_off
    unload
    rm -f "$PLIST"
    echo "Removed $LABEL. Logs are kept in $LOG_DIR; your database in ~/.control-centre (or DATA_DIR)."
    ;;
  restart)
    check_prereqs
    build
    write_plist
    launchctl kickstart -k "$DOMAIN/$LABEL" 2>/dev/null || load
    health
    ;;
  deploy)
    check_prereqs
    (cd "$APP_DIR" && npm install --no-fund --no-audit && npm run typecheck && npm run build)
    smoke_test || { echo "Deploy stopped: the running service was left as it is."; exit 1; }
    if ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      echo "Build passed, but the service isn't installed. Run: scripts/service.sh install"
      exit 0
    fi
    request_restart
    ;;
  update)
    update
    ;;
  auto-update)
    case "${2:-}" in
      on) auto_update_on ;;
      off) auto_update_off ;;
      *) echo "Usage: scripts/service.sh auto-update on|off"; exit 1 ;;
    esac
    ;;
  awake)
    case "${2:-}" in
      on) awake_on ;;
      off) awake_off ;;
      status | "") awake_status ;;
      *) echo "Usage: scripts/service.sh awake on|off|status"; exit 1 ;;
    esac
    ;;
  voice)
    voice_setup
    ;;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E '^\s*(state|pid|last exit code)' || echo "Not installed."
    health || true
    echo "Release: $(cat "$(data_dir)/deployed-release" 2>/dev/null || echo "none deployed by auto-update")"
    if launchctl print "$DOMAIN/$UPDATER_LABEL" >/dev/null 2>&1; then echo "Auto-update: on"; else echo "Auto-update: off"; fi
    ;;
  logs)
    mkdir -p "$LOG_DIR"
    touch "$LOG_DIR/out.log" "$LOG_DIR/err.log"
    tail -n 50 -f "$LOG_DIR/out.log" "$LOG_DIR/err.log"
    ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
