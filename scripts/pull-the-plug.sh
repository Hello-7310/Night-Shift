#!/usr/bin/env bash
set -euo pipefail

# Demonstrates crash-safe recovery: launches the crew, SIGKILLs it mid-job,
# then resumes from the exact saved ledger state without repeating finished work.

echo "==> [pull-the-plug] Starting crew in background..."
npm run cycle &
CREW_PID=$!
echo "==> [pull-the-plug] Crew PID: ${CREW_PID}"

sleep "${KILL_AFTER_SECONDS:-4}"

if kill -0 "${CREW_PID}" 2>/dev/null; then
  echo "==> [pull-the-plug] Sending SIGKILL (-9) to PID ${CREW_PID}..."
  kill -9 "${CREW_PID}" || true
  wait "${CREW_PID}" 2>/dev/null || true
else
  echo "==> [pull-the-plug] Process already exited before kill window."
fi

echo "==> [pull-the-plug] Saved ledger status right after SIGKILL:"
npm run status

echo "==> [pull-the-plug] Resuming from last saved step..."
npm run resume
echo "==> [pull-the-plug] Recovery complete."
