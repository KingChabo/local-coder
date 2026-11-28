#!/usr/bin/env bash
# Local Coder launcher (terminal: `local-coder [folder]`, desktop: the "Local Coder" menu entry).
# Robust start: checks the install, explains problems (terminal + desktop notification + log), never installs anything.
SCRIPT="$(readlink -f "${BASH_SOURCE[0]}")"
DIR="$(dirname "$SCRIPT")"
LOG_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/local-coder"
LOG="$LOG_DIR/launcher.log"
mkdir -p "$LOG_DIR" 2>/dev/null
# keep the log small
if [[ -f "$LOG" && $(stat -c %s "$LOG" 2>/dev/null || echo 0) -gt 1048576 ]]; then tail -c 200000 "$LOG" >"$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"; fi

say() { echo "Local Coder: $*" >&2; echo "$(date '+%F %T') $*" >>"$LOG" 2>/dev/null; }
fatal() {
  say "$1"
  [[ -n "$2" ]] && say "Fix: $2"
  # started from the desktop menu there is no terminal: show it as a notification too
  if [[ ! -t 2 ]] && command -v notify-send >/dev/null 2>&1; then
    notify-send -a "Local Coder" -i dialog-error "Local Coder cannot start" "$1${2:+\nFix: $2}" 2>/dev/null
  fi
  exit 1
}

# resolve relative path args to absolute before changing directory
args=()
for a in "$@"; do
  if [[ "$a" != -* && -e "$a" ]]; then args+=("$(readlink -f "$a")"); else args+=("$a"); fi
done

cd "$DIR" || fatal "app folder $DIR is missing"

# a parent shell from a Node/Electron tool can leak this and turn Electron into plain node
unset ELECTRON_RUN_AS_NODE ELECTRON_NO_ATTACH_CONSOLE

EL=node_modules/electron/dist/electron
[[ -d node_modules ]] || fatal "dependencies are not installed" "cd $DIR && npm install && node node_modules/electron/install.js && npx electron-rebuild -f -w node-pty"
[[ -x "$EL" ]] || fatal "the Electron binary is missing (npm blocked its download script)" "cd $DIR && node node_modules/electron/install.js"
[[ -f node_modules/node-pty/build/Release/pty.node ]] || say "warning: node-pty is not built, the terminal will not work. Fix: cd $DIR && npx electron-rebuild -f -w node-pty"

if ! curl -fs -m 2 http://127.0.0.1:11434/api/version >/dev/null 2>&1; then
  say "hint: Ollama is not reachable on 127.0.0.1:11434 - the AI needs it. Start it with: sudo systemctl start ollama"
fi

# Chromium's sandbox helper must be root-owned + setuid (run fix-sandbox-sudo.sh once).
SB=node_modules/electron/dist/chrome-sandbox
extra=()
if [[ "$(stat -c '%U %a' "$SB" 2>/dev/null)" != "root 4755" ]]; then
  say "note: running without Chromium sandbox. Fix once with: sudo $DIR/fix-sandbox-sudo.sh"
  extra+=(--no-sandbox)
fi

say "starting (${args[*]:-no folder})"
if [[ -t 2 ]]; then
  exec "$EL" . --ozone-platform-hint=auto "${extra[@]}" "${args[@]}"
fi
# desktop start: no terminal, so Electron's own messages go to the log
exec "$EL" . --ozone-platform-hint=auto "${extra[@]}" "${args[@]}" >>"$LOG" 2>&1
