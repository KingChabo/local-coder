#!/usr/bin/env bash
# Installs the desktop entry and a `local-coder` command for the current user.
set -euo pipefail
DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
mkdir -p "$HOME/.local/share/applications" "$HOME/.local/bin"
sed -e "s#^Exec=.*#Exec=$DIR/local-coder.sh %F#" -e "s#^Icon=.*#Icon=$DIR/assets/icon.svg#" \
  "$DIR/local-coder.desktop" > "$HOME/.local/share/applications/local-coder.desktop"
ln -sf "$DIR/local-coder.sh" "$HOME/.local/bin/local-coder"
command -v update-desktop-database >/dev/null && update-desktop-database "$HOME/.local/share/applications" || true
echo "Installed: ~/.local/share/applications/local-coder.desktop and ~/.local/bin/local-coder"
