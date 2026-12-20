#!/usr/bin/env bash
set -euo pipefail

# Safe dry-run (no edits, no pushes, no PRs) to validate config, Omega runtime, and reporting.
export DRY_RUN=true
export MAX_RUNTIME_HOURS=0.5
export CYCLE_INTERVAL_MINUTES=5

npm run cycle
npm run report
