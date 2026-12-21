# Tirion Notes (Verified CLI Behavior)

Verified locally against `tirion doctor`, `tirion --help`, and `tirion help headless`.

## Installed Version

- `tirion 0.5.0.983+a793bae22837` (`x86_64-pc-windows-msvc`)
- Location: `C:\Users\ANIL KUMAR\AppData\Local\Programs\tirion\tirion.exe`

## Headless Runner Flags Used

In `crew/lib/tirion-runner.ts`, we invoke Tirion directly via Node's `execFile` (no shell interpolation):

```text
tirion -C <worktreePath> \
  --prompt "<task>" \
  --format jsonl \
  --prompt-permission-mode allow-and-record \
  --timeout <seconds> \
  -o <lastMessageFile> \
  --result-file <resultFile>
```

Optional flags forwarded when configured in `.env`:
- `--build-provider-profile <profile>`
- `--build-base-model <model>`
- `--ephemeral`

## Key Exit Codes Observed (`tirion --help`)

- `0`: success
- `1`: operation failed
- `2`: usage error
- `3`: not found
- `75`: connection lost (safe to retry)
- `130`: interrupted (`SIGINT`)
- `143`: terminated (`SIGTERM` or `--timeout` expired)

## Local `tirion doctor` Notes

- Built-in parser health passed (`34` backends, `40/40` grammars).
- Warning observed: provider credentials (`openai` profile) must be configured via `tirion auth` before live LLM fixing runs.
- On Windows, the sandboxed shell spawner reported `windows-restricted-token` needing a non-restricted environment when memory commit was high.

## Feedback Notes for Hackathon Form

- `--format jsonl` plus `--result-file` and `-o` make headless orchestration extraordinarily clean and debuggable.
- **JSONL schema detail (`v0.5.0.983`)**: `session_id`, final `text`, and `cost.estimated_usd_micros` are nested under `event.data` (e.g., `stream_header.data.session_id`, `completed.data.text`, `completed.data.cost.estimated_usd_micros`). Our parser supports both nested v0.5.0.983 events and flat fallback fields.
- **Free-tier TPM pitfall**: Tirion budgets ~12,000 input tokens for tool schemas + instructions ahead of each prompt, so models with a 16k free-tier TPM limit (like `gemma-4-31b-it`) immediately hit `RESOURCE_EXHAUSTED`. Switching to `gemini-3.5-flash-lite` or `gemini-3.1-flash-lite` worked reliably (~3–5s, ~$0.003/call). Also note `gemini-2.5-flash-lite` returns `NOT_FOUND` for new keys with a helpful pointer to `gemini-3.5-flash-lite`.
- Separating `--access` (policy) from `--prompt-permission-mode` (`allow-and-record`, `auto-approve-ask`, `fail-on-ask`) is great design for unattended night runs.
- Clear warning messages in `tirion doctor` immediately flag missing provider credentials before starting a 6-hour run.
