#!/usr/bin/env bash
# Run once with sudo: lets Local Coder start WITH Chromium's security sandbox.
# Electron's chrome-sandbox helper must be owned by root with the setuid bit.
# (Needed again after `npm install` replaces node_modules/electron.)
set -e
DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
H="$DIR/node_modules/electron/dist/chrome-sandbox"
[ -f "$H" ] || { echo "not found: $H (run npm install first)"; exit 1; }
chown root:root "$H"
chmod 4755 "$H"
ls -l "$H"
echo "OK - Local Coder can now start without --no-sandbox."
