#!/usr/bin/env bash
# Runs the control centre as a service that starts at login and restarts if it crashes: a
# LaunchAgent on macOS, a systemd user service on Linux and in WSL on Windows.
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
#                                 your password once: changing sleep needs admin rights). In
#                                 WSL: Windows doesn't sleep, or sleep on a closed lid, on mains
#   scripts/service.sh keepalive on|off
#                                 WSL only: keep WSL running after its terminal closes, and
#                                 start it when you log in to Windows (install turns this on)
#   scripts/service.sh voice      set up voice calls' speech on this Mac (Whisper alone on Linux): Whisper (whisper.cpp
#                                 and its turbo model) and Parakeet to hear you, Kokoro on the
#                                 GPU (MLX) to speak (Apple Silicon only)
#   scripts/service.sh status     is it running, and does it answer
#   scripts/service.sh logs       follow the logs
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# onnxruntime-node (Kokoro on the CPU) otherwise fetches CUDA binaries on Linux x64, which the
# app never uses, and that download can 404 and fail npm install.
export ONNXRUNTIME_NODE_INSTALL_CUDA="${ONNXRUNTIME_NODE_INSTALL_CUDA:-skip}"

case "$(uname)" in
  Darwin) PLATFORM=mac ;;
  Linux) PLATFORM=linux ;;
  *) PLATFORM=other ;;
esac
# WSL is Linux inside Windows: systemd runs the app, and Windows keeps WSL itself running.
WSL=0
[[ $PLATFORM == linux ]] && grep -qi microsoft /proc/version 2>/dev/null && WSL=1

# macOS: launchd
LABEL="com.$(id -un).control-centre"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UPDATER_LABEL="$LABEL.updater"
UPDATER_PLIST="$HOME/Library/LaunchAgents/$UPDATER_LABEL.plist"
DOMAIN="gui/$(id -u)"

# Linux: systemd, as the user (no root needed)
UNIT=control-centre
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UPDATER_UNIT=control-centre-updater
# Talk to the user's own systemd even from a shell that doesn't say where it listens: one
# started by wsl.exe from Windows, or by WSLg, which points XDG_RUNTIME_DIR at its own folder.
if [[ $PLATFORM == linux && -S "/run/user/$(id -u)/bus" ]]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u)/bus"
fi

if [[ $PLATFORM == mac ]]; then
  LOG_DIR="$HOME/Library/Logs/control-centre"
else
  LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/control-centre/logs"
fi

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

# Linux: systemd has to be running, and reachable as this user.
check_systemd() {
  if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then return 0; fi
  echo "systemd isn't running for this user, and the service needs it."
  if [[ -d /run/systemd/system ]]; then
    echo "systemd runs, but not for $(id -un). Start it for them, at boot as well:"
    echo "  sudo loginctl enable-linger $(id -un)"
    ((WSL)) && echo "  (or from Windows, with no password: wsl -d ${WSL_DISTRO_NAME:-Ubuntu} -u root -- loginctl enable-linger $(id -un))"
  elif ((WSL)); then
    echo "Turn it on for this WSL distro, then restart WSL. From Windows (PowerShell):"
    echo "  wsl -d ${WSL_DISTRO_NAME:-Ubuntu} -u root -- sh -c 'printf \"[boot]\\nsystemd=true\\n\" >> /etc/wsl.conf'"
    echo "  wsl --terminate ${WSL_DISTRO_NAME:-Ubuntu}"
    echo "then open it again and run this once more."
  fi
  exit 1
}

check_prereqs() {
  case $PLATFORM in
    mac) ;;
    linux) check_systemd ;;
    *) echo "This script runs on macOS, Linux, or WSL on Windows."; exit 1 ;;
  esac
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

# A value for a systemd unit file, quoted: systemd reads % as a specifier and $ as a variable.
sd_quote() {
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  v="${v//%/%%}"
  v="${v//\$/\$\$}"
  printf '"%s"' "$v"
}

# As the LaunchAgent does: PATH is captured from this shell so agents' Bash commands find git,
# gh, node and the rest. KillMode=process restarts only the server, as launchd does, so a dev
# server an agent started detached outlives a deploy (Claude Code exits on its own once the
# server that started it has gone).
write_unit() {
  local node_bin
  node_bin="$(command -v node)"
  mkdir -p "$LOG_DIR" "$UNIT_DIR"
  cat > "$UNIT_DIR/$UNIT.service" <<EOF
[Unit]
Description=Control centre
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$(sd_quote "$node_bin") --disable-warning=ExperimentalWarning $(sd_quote "$APP_DIR/dist/server/index.js")
Environment=$(sd_quote "PATH=$PATH")
Environment=$(sd_quote "HOME=$HOME")
Restart=always
RestartSec=5
KillMode=process
StandardOutput=append:$LOG_DIR/out.log
StandardError=append:$LOG_DIR/err.log

[Install]
WantedBy=default.target
EOF
}

# A timer that runs `update` every 5 minutes.
write_updater_unit() {
  mkdir -p "$LOG_DIR" "$UNIT_DIR"
  cat > "$UNIT_DIR/$UPDATER_UNIT.service" <<EOF
[Unit]
Description=Control centre updater

[Service]
Type=oneshot
WorkingDirectory=$APP_DIR
ExecStart=/bin/bash $(sd_quote "$APP_DIR/scripts/service.sh") update
Environment=$(sd_quote "PATH=$PATH")
Environment=$(sd_quote "HOME=$HOME")
StandardOutput=append:$LOG_DIR/updater.log
StandardError=append:$LOG_DIR/updater.log
EOF
  cat > "$UNIT_DIR/$UPDATER_UNIT.timer" <<EOF
[Unit]
Description=Check for control centre releases every 5 minutes

[Timer]
OnActiveSec=1min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
}

auto_update_on() {
  if [[ $PLATFORM == mac ]]; then
    launchctl bootout "$DOMAIN/$UPDATER_LABEL" 2>/dev/null || true
    write_updater_plist
    launchctl bootstrap "$DOMAIN" "$UPDATER_PLIST"
    launchctl enable "$DOMAIN/$UPDATER_LABEL"
  else
    write_updater_unit
    systemctl --user daemon-reload
    systemctl --user enable --now "$UPDATER_UNIT.timer" >/dev/null 2>&1
  fi
  echo "Auto-update is on: new releases are deployed within 5 minutes. Log: $LOG_DIR/updater.log"
}

auto_update_off() {
  if [[ $PLATFORM == mac ]]; then
    launchctl bootout "$DOMAIN/$UPDATER_LABEL" 2>/dev/null || true
    rm -f "$UPDATER_PLIST"
  else
    systemctl --user disable --now "$UPDATER_UNIT.timer" >/dev/null 2>&1 || true
    rm -f "${UNIT_DIR:?}/${UPDATER_UNIT:?}.service" "${UNIT_DIR:?}/${UPDATER_UNIT:?}.timer"
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  echo "Auto-update is off."
}

auto_update_is_on() {
  if [[ $PLATFORM == mac ]]; then
    launchctl print "$DOMAIN/$UPDATER_LABEL" >/dev/null 2>&1
  else
    systemctl --user is-enabled --quiet "$UPDATER_UNIT.timer" 2>/dev/null
  fi
}

# --- WSL: Windows has to keep WSL running ----------------------------------------------------
# WSL shuts a distro down soon after its last terminal closes, services and all. A small script
# in the Windows Startup folder holds a session open, hidden, from the moment you log in to
# Windows, so the app (and the user's systemd, which starts it) keep going. No admin needed.

# Runs a Windows command from a Windows folder, so cmd and PowerShell don't warn about the path.
win() { (cd /mnt/c 2>/dev/null || cd /; "$@") 2>/dev/null | tr -d '\r'; }

KEEPALIVE_NAME=control-centre-wsl.vbs
# The process holding the session open, named so it's never mistaken for anything else.
KEEPALIVE_PROC=control-centre-keepalive

keepalive_file() {
  local startup
  startup="$(win powershell.exe -NoProfile -Command "[Environment]::GetFolderPath('Startup')")"
  [[ -n "$startup" ]] || { echo "Couldn't reach Windows from WSL (is interop turned off?)." >&2; return 1; }
  echo "$(wslpath -u "$startup")/$KEEPALIVE_NAME"
}

keepalive_on() {
  ((WSL)) || { echo "keepalive is for WSL on Windows."; return 1; }
  local file
  file="$(keepalive_file)" || return 1
  printf 'CreateObject("WScript.Shell").Run "wsl.exe -d %s --exec /bin/bash -c ""exec -a %s sleep infinity""", 0, False\r\n' \
    "$WSL_DISTRO_NAME" "$KEEPALIVE_PROC" > "$file"
  # And now, so closing this terminal doesn't stop it either.
  pgrep -f "^$KEEPALIVE_PROC" >/dev/null || win wscript.exe "$(wslpath -w "$file")" || true
  # Start the user's systemd at boot as well, not only once someone logs in (allowed for
  # yourself on most distros; the keep-alive's own session starts it anyway).
  loginctl enable-linger "$(id -un)" 2>/dev/null || true
  echo "WSL keeps running in the background, and starts when you log in to Windows."
}

keepalive_off() {
  ((WSL)) || { echo "keepalive is for WSL on Windows."; return 1; }
  local file
  file="$(keepalive_file)" || return 1
  [[ "$(basename "$file")" == "$KEEPALIVE_NAME" ]] && rm -f "$file"
  pkill -f "^$KEEPALIVE_PROC" 2>/dev/null || true
  echo "Off: WSL stops a little while after its last terminal closes, and the app with it."
}

keepalive_status() {
  local file
  file="$(keepalive_file 2>/dev/null)" || return 0
  if [[ -f "$file" ]]; then echo "WSL keep-alive: on"; else echo "WSL keep-alive: off (WSL stops when its terminals close)"; fi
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

# WSL: the Windows power plan decides. On mains power, never sleep and ignore a closed lid; on
# battery, sleep as usual. `off` puts back Windows' defaults (sleep after 30 minutes, and on a
# closed lid).
win_awake() {
  local lid sleep_min
  if [[ "$1" == on ]]; then lid=0 sleep_min=0; else lid=1 sleep_min=30; fi
  if win powercfg.exe /change standby-timeout-ac "$sleep_min" >/dev/null &&
    win powercfg.exe /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION "$lid" >/dev/null &&
    win powercfg.exe /setactive SCHEME_CURRENT >/dev/null; then
    if [[ "$1" == on ]]; then echo "On mains power this PC no longer sleeps, even with the lid closed."
    else echo "Off: this PC sleeps after 30 minutes on mains power, and when you close the lid."; fi
  else
    echo "Windows didn't allow that change. Set it in Settings → System → Power instead:"
    echo "never sleep when plugged in, and do nothing when the lid closes (Control Panel → Power Options)."
    return 1
  fi
}

# Voice calls hear you with Whisper and answer with Kokoro, both on the Mac's GPU. Without this,
# calls still work, with the phone's speech recognition and Kokoro on the CPU.
voice_setup() {
  local data model venv
  if [[ $PLATFORM == linux && -z $WSL ]]; then
    voice_setup_linux
    return
  fi
  if [[ $PLATFORM != mac || "$(uname -m)" != arm64 ]]; then
    echo "Voice set up needs an Apple Silicon Mac (it runs the models on its GPU with MLX)."
    echo "Calls still work here: the phone's speech recognition hears you and Kokoro speaks, on the CPU."
    exit 1
  fi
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

# Linux: Whisper only (dictation and calls hear you with it), built from source with the Vulkan
# backend so it runs on any GPU with a Vulkan driver (AMD, Intel, NVIDIA), with no root needed.
# Needs git, a C++ compiler, the Vulkan headers and glslc (vulkan-headers, shaderc on Arch).
# cmake and SPIRV-Headers are fetched into DATA_DIR if missing. The voice stays Kokoro on the CPU.
voice_setup_linux() {
  local data model src deps cmake
  data="$(data_dir)"
  model="$data/models/whisper/ggml-large-v3-turbo-q5_0.bin"
  src="$data/whisper.cpp"
  deps="$data/build-deps"
  for tool in git c++ glslc; do
    command -v $tool >/dev/null || { echo "Needs $tool (on Arch: pacman -S git gcc shaderc vulkan-headers)."; exit 1; }
  done
  cmake="$(command -v cmake || true)"
  if [[ -z $cmake ]]; then
    [[ -x "$deps/venv/bin/cmake" ]] || { python3 -m venv "$deps/venv" && "$deps/venv/bin/pip" install -q cmake; }
    cmake="$deps/venv/bin/cmake"
  fi
  if [[ ! -f /usr/include/spirv/unified1/spirv.hpp && ! -f "$deps/prefix/include/spirv/unified1/spirv.hpp" ]]; then
    git clone -q --depth 1 https://github.com/KhronosGroup/SPIRV-Headers "$deps/SPIRV-Headers"
    "$cmake" -S "$deps/SPIRV-Headers" -B "$deps/spirv-build" -DCMAKE_INSTALL_PREFIX="$deps/prefix" -DSPIRV_HEADERS_ENABLE_TESTS=OFF >/dev/null
    "$cmake" --install "$deps/spirv-build" >/dev/null
  fi
  if [[ -d "$src/.git" ]]; then git -C "$src" pull -q --ff-only; else git clone -q --depth 1 https://github.com/ggml-org/whisper.cpp "$src"; fi
  echo "Building whisper.cpp with Vulkan (a few minutes)…"
  "$cmake" -S "$src" -B "$src/build" -DGGML_VULKAN=ON -DGGML_NATIVE=ON -DCMAKE_BUILD_TYPE=Release \
    -DWHISPER_BUILD_TESTS=OFF -DBUILD_SHARED_LIBS=OFF -DCMAKE_PREFIX_PATH="$deps/prefix" >/dev/null
  "$cmake" --build "$src/build" -j"$(nproc)" --target whisper-server >/dev/null
  if [[ ! -f "$model" ]]; then
    echo "Downloading the Whisper model (about 550 MB)…"
    mkdir -p "$(dirname "$model")"
    curl -fL --progress-bar -o "$model.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
    mv "$model.part" "$model"
  fi
  echo "Whisper is set up: dictation and calls hear you with it on the GPU. Restart the app to pick it up."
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
  if [[ $PLATFORM == mac ]]; then
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  else
    systemctl --user disable --now "$UNIT.service" >/dev/null 2>&1 || true
  fi
}

# Writes the service's definition and starts it, or restarts it onto a new build.
load() {
  if [[ $PLATFORM == mac ]]; then
    write_plist
    launchctl kickstart -k "$DOMAIN/$LABEL" 2>/dev/null || {
      launchctl bootstrap "$DOMAIN" "$PLIST"
      launchctl enable "$DOMAIN/$LABEL"
    }
  else
    write_unit
    systemctl --user daemon-reload
    systemctl --user enable "$UNIT.service" >/dev/null 2>&1
    systemctl --user restart "$UNIT.service"
  fi
}

installed() {
  if [[ $PLATFORM == mac ]]; then
    launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1
  else
    [[ -f "$UNIT_DIR/$UNIT.service" ]]
  fi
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
    load
    health
    auto_update_on
    ts=tailscale machine=mac
    [[ $PLATFORM == linux ]] && machine=computer
    if ((WSL)); then
      keepalive_on
      ts=tailscale.exe machine=pc
    fi
    cat <<EOF

Next, make it reachable from your phone over Tailscale (tailnet only, HTTPS):
  $ts serve --bg --https=443 http://127.0.0.1:$(port)
Then open the https://<this-$machine>.<your-tailnet>.ts.net address it prints.
EOF
    ;;
  uninstall)
    auto_update_off
    unload
    if [[ $PLATFORM == mac ]]; then
      rm -f "$PLIST"
    else
      rm -f "${UNIT_DIR:?}/${UNIT:?}.service"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
    if ((WSL)); then keepalive_off; fi
    echo "Removed the service. Logs are kept in $LOG_DIR; your database in ~/.control-centre (or DATA_DIR)."
    ;;
  restart)
    check_prereqs
    build
    load
    health
    ;;
  deploy)
    check_prereqs
    (cd "$APP_DIR" && npm install --no-fund --no-audit && npm run typecheck && npm run build)
    smoke_test || { echo "Deploy stopped: the running service was left as it is."; exit 1; }
    if ! installed; then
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
    if ((WSL)); then
      case "${2:-}" in
        on | off) win_awake "$2" ;;
        status | "") echo "Turn it on or off with: scripts/service.sh awake on|off (it changes Windows' power plan)" ;;
        *) echo "Usage: scripts/service.sh awake on|off"; exit 1 ;;
      esac
    elif [[ $PLATFORM != mac ]]; then
      echo "Keeping this computer awake is up to its own power settings."
    else
      case "${2:-}" in
        on) awake_on ;;
        off) awake_off ;;
        status | "") awake_status ;;
        *) echo "Usage: scripts/service.sh awake on|off|status"; exit 1 ;;
      esac
    fi
    ;;
  keepalive)
    case "${2:-}" in
      on) keepalive_on ;;
      off) keepalive_off ;;
      status | "") keepalive_status ;;
      *) echo "Usage: scripts/service.sh keepalive on|off"; exit 1 ;;
    esac
    ;;
  voice)
    voice_setup
    ;;
  status)
    if [[ $PLATFORM == mac ]]; then
      launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E '^\s*(state|pid|last exit code)' || echo "Not installed."
    elif installed; then
      systemctl --user show "$UNIT.service" -p ActiveState -p MainPID -p ExecMainStatus 2>/dev/null | sed 's/^/  /'
    else
      echo "Not installed."
    fi
    health || true
    echo "Release: $(cat "$(data_dir)/deployed-release" 2>/dev/null || echo "none deployed by auto-update")"
    if auto_update_is_on; then echo "Auto-update: on"; else echo "Auto-update: off"; fi
    if ((WSL)); then keepalive_status; fi
    ;;
  logs)
    mkdir -p "$LOG_DIR"
    touch "$LOG_DIR/out.log" "$LOG_DIR/err.log"
    tail -n 50 -f "$LOG_DIR/out.log" "$LOG_DIR/err.log"
    ;;
  *)
    sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
