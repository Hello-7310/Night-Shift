# Architecture — Night Shift Tech Debt Crew

## Multi-Agent Crew & Pipeline

```mermaid
flowchart LR
    S["1. SCOUT<br/>Sonar issues + PR checks"] --> T["2. TRIAGER<br/>Safety & severity rank"]
    T -->|"Safe local fix"| F["3. FIXER<br/>Worktree + Tirion CLI"]
    T -->|"Hotspot / Refactor / Config"| SK["SKIPPED<br/>(reason logged)"]
    F --> V["4. VERIFIER<br/>Tests + Push + Sonar Gate"]
    V -->|"Tests or Gate FAIL<br/>(retries <= 2)"| F
    V -->|"Tests + Gate OK"| G["5. GATEKEEPER<br/>Open PR (never merge)"]
    V -->|"Retries exhausted"| NH["NEEDS_HUMAN"]
    G --> R["6. REPORTER<br/>MD + HTML + Webhook"]
    S -.->|"Failed check on open PR"| F
```

## Per-Issue State Machine

```mermaid
stateDiagram-v2
    [*] --> DISCOVERED
    DISCOVERED --> TRIAGED
    DISCOVERED --> SKIPPED
    TRIAGED --> BRANCHED
    BRANCHED --> FIXED
    FIXED --> TESTED
    TESTED --> GATE_PASSED
    GATE_PASSED --> PR_OPENED
    PR_OPENED --> DONE
    BRANCHED --> NEEDS_HUMAN
    FIXED --> BRANCHED
    FIXED --> NEEDS_HUMAN
    PR_OPENED --> BRANCHED
    GATE_PASSED --> NEEDS_HUMAN
```

## Crash-Safety Invariants

1. **Persist before acting**: Every state transition calls `LedgerStore.save()`, which writes to a temp file in the same directory, calls `fsyncSync`, and atomically renames over `crew/state/ledger.json`.
2. **Omega workflow & memory checkpoints**: Each startup and cycle writes a durable checkpoint via `FileWorkflowRunStore` (`crew/state/omega/workflow-runs.json`) and records outcomes in `FileMemoryStore` (`crew/state/omega/memory.json`).
3. **Crash detection**: `markProcessStart()` leaves `activeProcess` populated while running and clears it only in `markProcessStop()`. If a process is `SIGKILL`ed, the next startup logs `PROCESS_CRASH_DETECTED` with the dead PID and heartbeat metadata.
4. **Exact resume messaging**: On startup, every non-terminal issue logs `RESUMED issue <key> from <STATE> (step i of n)`.
5. **Idempotent side effects**:
   - Deterministic branch names: `nightshift/<sanitizedIssueKey>`.
   - `Fixer` checks `git rev-list --count <base>..<branch>` and skips re-running Tirion when a fix commit already exists.
   - `Gatekeeper` calls `findOpenPrForBranch` before creating a PR.

## Safety Guardrails

| Guardrail | Enforcement |
| --- | --- |
| Never touch `main` | `assertNotProtectedBranch()` in `git-worktree.ts` & `github-client.ts` |
| Path allowlist | `ALLOWED_PATH_PREFIXES` checked by both `Triager` and `Fixer` |
| No config/CI edits | Blocks `.github/`, `sonar-project.properties`, `package.json`, `tsconfig*`, `eslint*`, `.env*`, `scripts/` |
| Max changed lines | `MAX_CHANGED_LINES` (default `80`) enforced on staged diff |
| No test deletions | Blocks deleting files matching `tests/`, `*.test.*`, `*.spec.*` |
| No rule weakening | Rejects added `NOSONAR`, `eslint-disable`, `@ts-ignore`, `@ts-nocheck`, `it.skip` |
| Retry & budget caps | `MAX_RETRIES_PER_ISSUE=2`, `MAX_ISSUES_PER_NIGHT`, `MAX_LLM_CALLS_PER_NIGHT`, `MAX_ESTIMATED_COST_USD` |
| Kill switch | Touch `./STOP` to stop cleanly between steps |
| Secret redaction | Automatic scrubbing of known env secrets and token regexes in logs & webhooks |
