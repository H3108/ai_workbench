#!/bin/bash
set -euo pipefail

touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" &
display_pid=$!
trap 'kill "$display_pid" 2>/dev/null || true' EXIT
for attempt in {1..30}; do
  if xdotool getdisplaygeometry >/dev/null 2>&1; then
    openbox &
    systemd-notify --ready
    wait "$display_pid"
    exit $?
  fi
  sleep 0.2
done
exit 1
