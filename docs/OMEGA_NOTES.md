# Omega Notes (Verified Against Published Packages)

All Omega APIs in this repository were verified directly against the installed npm packages (`node_modules/@future-agi/omega-*`) rather than guessed from docs or memory.

## Installed Versions

| Package | Version | Scope Check |
| --- | --- | --- |
| `@future-agi/omega-core` | `1.8.3` | Future AGI official scope |
| `@future-agi/omega-sdk` | `1.8.3` | Future AGI official scope |
| `@future-agi/omega-memory` | `1.8.3` | Future AGI official scope |

> Confirmed: **no** packages from the unrelated `@omega` scope are installed.

## Verified APIs Used in This Repo

1. **`@future-agi/omega-core`**
   - `createOmega({ agents, defaultAgent })` — registers the 6 specialist agents (`scout`, `triager`, `fixer`, `verifier`, `gatekeeper`, `reporter`).
   - `agent({ id, name, instructions, model })` — defines each specialist with clear role boundaries.
   - `defineCrew({ app, tasks })` — binds the sequential task graph with explicit `context: [...]` handoffs between tasks (`scout_scan` -> `triage_rank` -> `fix_with_tirion` -> `verify_gate` -> `gatekeep_pr` -> `morning_report`).
   - `defineWorkflow({ id, name, outputNodeId, steps, edges })` — defines the checkpointed cycle workflow.
   - `FileWorkflowRunStore(filePath)` — cross-process durable workflow run store persisted under `crew/state/omega/workflow-runs.json`.
   - Note: `createProviderFromModel` exists internally in `models.d.ts`, while the root `index.d.ts` does not expose `./models` as a subpath export. We avoid relying on undocumented subpaths and configure `model` strings directly on `agent(...)`.

2. **`@future-agi/omega-memory`**
   - `FileMemoryStore(filePath, { lexical: true })` — persistent governed memory store saved under `crew/state/omega/memory.json`.
   - `createMemoryRecord({ content, scope: "workspace", workspaceId, tags, importance })` — records overnight issue outcomes and lessons for recall across cycles and restarts. (Verified runtime check: `workspace`-scoped records strictly require `workspaceId`.)
   - **Encryption at rest**: `FileWorkflowRunStore` requires a 32-byte base64 `OMEGA_STORE_KEY` or a writable `OMEGA_HOME` for `store.key`. Our runtime automatically falls back `OMEGA_HOME` to `cfg.omegaStateDir` when neither is provided (and gitignores `store.key`).

3. **`@future-agi/omega-sdk`**
   - `PUBLIC_SDK_VALUE_EXPORTS` verified available; re-exports `createOmega`, `agent`, `tool`, `runAgent`, `evaluate`, `FleetClient`, and `traced`.

## Cookbook Alignment

- **Cookbook 39 (`crash-safe-workflow`)**: Checkpoints are persisted before advancing (`LedgerStore` atomic write + `FileWorkflowRunStore.save`). On restart, the crew resumes from the last saved state without re-running completed side effects (e.g., never re-runs Tirion if a fix commit already exists on `nightshift/<issueKey>`).
- **Cookbook 41 (`nightly-scheduled-agent`)**: Scheduler runs recurring cycles every 20–30 minutes across a 6+ hour window (`MAX_RUNTIME_HOURS`), checking for new issues AND re-checking open PRs on every cycle.
- **Cookbook 52 (coding-agent CLI as a worker)**: `crew/lib/tirion-runner.ts` supervises `tirion --prompt` headless runs with `execFile`, explicit `--timeout`, `--format jsonl` streaming parse, and `--result-file` capture.

## Feedback Notes for Hackathon Form

- **Windows symlink lock bug in `@future-agi/omega-memory@1.8.3`**: `FileMemoryStore.flush()` uses `fs.symlink()` for `memory.json.selection-dispatch.lock`, which throws `EPERM: operation not permitted, symlink` on standard non-admin Windows machines. Meanwhile `FileWorkflowRunStore` uses a directory lock (`withDirectoryLock`), which works cleanly on Windows! We implemented a clean fallback to `InMemoryMemoryStore` + atomic JSON persistence when that `EPERM symlink` error occurs.
- The `.d.ts` surface of `@future-agi/omega-core` is very thorough and cleanly structured; adding a small "Quick Crew + FileWorkflowRunStore" guide directly in the package README would make onboarding even faster.
- Exposing `./models` in `package.json` `exports` (or re-exporting `createProviderFromModel` explicitly in `index.d.ts`) would reduce confusion for TypeScript ESM consumers with strict `moduleResolution: "NodeNext"`.
- Having built-in `FileMemoryStore` with lexical search and `FileWorkflowRunStore` with locking out of the box made crash-safe state trivial to wire without extra databases.
