#!/bin/sh
# Stitch Worker — lends this device (a Raspberry Pi, Linux, a Mac, Termux on Android) to Stitch on __PCNAME__.
# Served by that PC. Run:  curl -fsSL __PC__/api/worker/install.sh | sh -s -- <pairing code>
# To update a worker that's already paired:  curl -fsSL __PC__/api/worker/install.sh | sh -s -- update
set -e
PC="__PC__"
CODE="$1"
if [ -z "$CODE" ]; then
  echo "Usage: curl -fsSL $PC/api/worker/install.sh | sh -s -- <the code Stitch shows in Settings > Computers > Devices>"
  exit 1
fi
DIR="${STITCH_WORKER_DIR:-$HOME/.stitch-worker}"
PY="$(command -v python3 || command -v python || true)"
if [ -z "$PY" ]; then
  if [ -n "$TERMUX_VERSION" ] && command -v pkg >/dev/null 2>&1; then
    pkg install -y python
    PY="$(command -v python3)"
  else
    echo "Stitch Worker needs Python 3 (on a Raspberry Pi / Debian / Ubuntu: sudo apt install python3)."
    exit 1
  fi
fi
mkdir -p "$DIR"
curl -fsSL "$PC/api/worker/stitch_worker.py" -o "$DIR/stitch_worker.py.new"
mv "$DIR/stitch_worker.py.new" "$DIR/stitch_worker.py"
if [ "$CODE" != "update" ]; then
  "$PY" "$DIR/stitch_worker.py" pair "$PC" "$CODE"
fi
"$PY" "$DIR/stitch_worker.py" service
