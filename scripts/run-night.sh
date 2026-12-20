#!/usr/bin/env bash
set -euo pipefail

# Runs an unattended 6+ hour Night Shift session with timestamped logs in runs/.
rm -f STOP

export MAX_RUNTIME_HOURS="${MAX_RUNTIME_HOURS:-6.5}"
export CYCLE_INTERVAL_MINUTES="${CYCLE_INTERVAL_MINUTES:-25}"

echo "==> Starting Night Shift for ${MAX_RUNTIME_HOURS}h (cycle every ${CYCLE_INTERVAL_MINUTES}m)"
echo "==> Touch ./STOP at any time for a clean stop."

npm run build
if command -v caffeinate >/dev/null 2>&1; then
  exec caffeinate -i node dist/crew/index.js run
else
  exec node dist/crew/index.js run
fi
