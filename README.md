# Night Shift Tech Debt Crew

An autonomous overnight crew of AI agents built on **Future AGI Omega**, **Sonar Tirion**, and **SonarQube Cloud** that discovers safe tech-debt issues, fixes them in isolated git worktrees via `tirion --prompt`, verifies tests and the SonarQube PR quality gate, and wakes you up with PRs and an honest morning report.

> Built for the **WeMakeDevs "Night Shift" Hackathon** (Dec 17–23, 2026). All code was written in a fresh public repository with no employer code, data, or secrets.

---

## Problem

Small SonarQube code smells, unused variables, and safe local bugs pile up while engineers ship features. Leaving an unguarded AI coding agent loose overnight is risky — it can edit CI configs, weaken rules, spin out on retries, or lose progress on a crash.

**Night Shift Tech Debt Crew** solves that with a **6-agent Omega crew**, **Tirion** as the headless coding worker, **atomic crash-safe checkpoints**, **strict diff guardrails**, and **SonarQube Cloud as the non-negotiable gatekeeper**. Nothing ever merges automatically.

---

## Architecture

```mermaid
flowchart LR
    SCOUT["1. SCOUT<br/>Sonar API + PR checks"] --> TRIAGER["2. TRIAGER<br/>Safety & severity rank"]
    TRIAGER -->|"Safe local fix"| FIXER["3. FIXER<br/>Worktree + tirion --prompt"]
    TRIAGER -->|"Unsafe / refactor / config"| SKIP["SKIPPED (reason logged)"]
    FIXER --> VERIFIER["4. VERIFIER<br/>Tests + Push + Sonar Gate"]
    VERIFIER -->|"Fail (<=2 retries)"| FIXER
    VERIFIER -->|"Pass"| GATEKEEPER["5. GATEKEEPER<br/>Open PR (never merge)"]
    VERIFIER -->|"Exhausted"| HUMAN["NEEDS_HUMAN"]
    GATEKEEPER --> REPORTER["6. REPORTER<br/>MD + HTML + Slack/Discord"]
```

- **State machine per issue:** `DISCOVERED -> TRIAGED -> BRANCHED -> FIXED -> TESTED -> PR_OPENED -> GATE_PASSED -> DONE` (with side states `SKIPPED`, `FAILED`, `NEEDS_HUMAN`).
- **Atomic ledger:** `crew/state/ledger.json` (temp file + `fsync` + atomic rename) paired with Omega's `FileWorkflowRunStore` and `FileMemoryStore`.
- See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/OMEGA_NOTES.md](docs/OMEGA_NOTES.md), and [docs/TIRION_NOTES.md](docs/TIRION_NOTES.md).

---

## Setup

### Prerequisites
- Node.js `>= 22.18`
- Git
- **Tirion CLI** installed and authenticated (`tirion doctor`)
- **SonarQube Cloud** project connected to your repository with GitHub Actions
- A **real** target repository in `target/` (or via `TARGET_REPO_PATH`) — see [target/README.md](target/README.md)

### 1. Install Dependencies
```bash
npm install
```
Omega packages installed (only `@future-agi/*`, never `@omega`):
- `@future-agi/omega-core`
- `@future-agi/omega-sdk`
- `@future-agi/omega-memory`

### 2. Configure Environment
```bash
cp .env.example .env
```
Fill in:
- `TARGET_REPO_PATH`, `TARGET_BASE_BRANCH`, `TARGET_TEST_COMMAND`
- `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION`, `SONAR_TOKEN` (`SONAR_DATA_SOURCE=rest` or `cli` — never requires `sonar remediate`)
- `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`
- `OMEGA_MODEL` (`openai:gpt-4o-mini`, `anthropic:...`, or `ollama:...`) and corresponding API key / `OLLAMA_BASE_URL`
- `TIRION_BIN`, `TIRION_TIMEOUT_SECONDS`, `TIRION_PERMISSION_MODE`
- Optional: `SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL`, `FI_API_KEY`, `FI_SECRET_KEY`

### 3. Configure SonarQube Cloud (GitHub Action)
Add `SONAR_TOKEN` as a repository secret and update `sonar-project.properties` with your `sonar.projectKey` and `sonar.organization`. The included workflow (`.github/workflows/sonar.yml`) runs typecheck, lint, Vitest with `coverage/lcov.info`, and SonarQube Cloud analysis on pushes to `main` and all PRs.

---

## How to Run a Night

```bash
# Safe single-cycle dry run (no edits, pushes, or PRs)
DRY_RUN=true npm run cycle

# Build & run an unattended 6+ hour shift (timestamped logs go to runs/)
bash scripts/run-night.sh

# Check current ledger status anytime
npm run status

# Cleanly stop after the current step
touch STOP
```

Logs are written with ISO timestamps, agent name, issue key, state transition, duration, and automatic secret redaction to `runs/night-shift-YYYY-MM-DD.log`.

---

## Pull-the-Plug Crash Recovery Test

```bash
# Linux / macOS / Git Bash
bash scripts/pull-the-plug.sh

# Windows PowerShell
powershell -ExecutionPolicy Bypass -File scripts/pull-the-plug.ps1
```

This launches the crew, force-kills it mid-job (`SIGKILL` / `Stop-Process -Force`), prints the persisted ledger state, and runs `npm run resume`. On restart you will see:

```text
Detected unclean shutdown of previous process pid=<pid>. Resuming from saved ledger.
RESUMED issue <key> from <STATE> (step i of 8)
```

Completed work (including existing fix commits on `nightshift/<issueKey>` and already-open PRs) is never repeated.

---

## Morning Report

After a shift (or anytime via `npm run report`), Reporter generates:
- `report/morning-report-<YYYY-MM-DD>.md` — concise, honest Markdown summary
- `report/dashboard-<YYYY-MM-DD>.html` & `report/latest.html` — self-contained interactive dark-mode dashboard (KPI cards, quality gate badge, "Needs you" PR queue, SVG outcome breakdown chart, filterable/searchable issue ledger with expandable state traces, crash/resume timeline)
- Optional Slack / Discord webhook message (`npm run report -- --notify`)

---

## Development & Verification

```bash
npm run typecheck
npm run lint
npm run test:coverage
npm run build
```

---

## Tools Used

Listed honestly per hackathon rules:
- **Tirion** (`tirion --prompt`, v0.5.0.983) — primary headless code-fixing worker used by the Fixer agent to generate every automated PR diff.
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` v1.8.3) — multi-agent crew orchestration, durable workflow checkpoints (`FileWorkflowRunStore`), and persistent memory (`FileMemoryStore`).
- **SonarQube Cloud** — static analysis, PR quality gates, and coverage verification.
- **Antigravity (AI coding assistant)** — used during initial project scaffolding, architecture drafting, documentation, and test generation.

---

## Known Limits

- Live Tirion runs require provider credentials configured in `tirion auth` and a real git target repo with working tests and SonarQube Cloud integration.
- Security hotspots, vulnerabilities, large refactors (e.g., cognitive complexity `S3776`), test files, and CI/config edits are intentionally skipped for human review.
- `sonar-project.properties` ships with `OWNER` placeholders that must be replaced with your SonarQube Cloud organization and project key once connected.
- On Windows without `caffeinate`, ensure system sleep settings are adjusted before running an unattended 6-hour shift.

## License

MIT — see [LICENSE](LICENSE).
