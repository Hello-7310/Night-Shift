import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TirionRunResult } from "../types.js";

export interface TirionRunnerConfig {
  bin: string;
  timeoutSeconds: number;
  permissionMode: "auto-approve-ask" | "allow-and-record" | "fail-on-ask";
  buildProviderProfile?: string | undefined;
  buildBaseModel?: string | undefined;
}

export interface TirionTaskInput {
  cwd: string;
  prompt: string;
  issueKey: string;
  ephemeral?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface ParsedTirionStream {
  sessionId: string | null;
  eventsCount: number;
  lastMessage: string;
  estimatedCostUsd: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function readCostUsd(obj: Record<string, unknown>): number {
  let maxUsd = 0;
  if (typeof obj.cost_usd === "number" && Number.isFinite(obj.cost_usd)) {
    maxUsd = Math.max(maxUsd, obj.cost_usd);
  }
  if (typeof obj.estimated_cost_usd === "number" && Number.isFinite(obj.estimated_cost_usd)) {
    maxUsd = Math.max(maxUsd, obj.estimated_cost_usd);
  }
  if (typeof obj.estimated_usd_micros === "number" && Number.isFinite(obj.estimated_usd_micros)) {
    maxUsd = Math.max(maxUsd, obj.estimated_usd_micros / 1_000_000);
  }
  const nestedCost = asRecord(obj.cost);
  if (nestedCost && typeof nestedCost.estimated_usd_micros === "number" && Number.isFinite(nestedCost.estimated_usd_micros)) {
    maxUsd = Math.max(maxUsd, nestedCost.estimated_usd_micros / 1_000_000);
  }
  return maxUsd;
}

export function parseTirionJsonlStream(stdout: string): ParsedTirionStream {
  let sessionId: string | null = null;
  let eventsCount = 0;
  let lastMessage = "";
  let estimatedCostUsd = 0;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    eventsCount += 1;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      const data = asRecord(event.data);

      if (!sessionId) {
        if (typeof event.session_id === "string") {
          sessionId = event.session_id;
        } else if (data && typeof data.session_id === "string") {
          sessionId = data.session_id;
        }
      }

      estimatedCostUsd = Math.max(estimatedCostUsd, readCostUsd(event));
      if (data) {
        estimatedCostUsd = Math.max(estimatedCostUsd, readCostUsd(data));
      }

      if (event.type === "completed" && data && typeof data.text === "string" && data.text.length > 0) {
        lastMessage = data.text;
      } else if (typeof event.text === "string" && event.text.length > 0) {
        lastMessage = event.text;
      } else if (typeof event.content === "string" && event.content.length > 0) {
        lastMessage = event.content;
      } else if (typeof event.message === "string" && event.message.length > 0) {
        lastMessage = event.message;
      }
    } catch {
      // Non-JSON diagnostic line; preserve as fallback if no JSON message captured.
      if (!lastMessage) {
        lastMessage = trimmed;
      }
    }
  }

  return { sessionId, eventsCount, lastMessage, estimatedCostUsd };
}

export function buildTirionArgs(
  cfg: TirionRunnerConfig,
  task: TirionTaskInput,
  lastMessageFile: string,
  resultFile: string,
): string[] {
  const args: string[] = [
    "-C",
    task.cwd,
    "--prompt",
    task.prompt,
    "--format",
    "jsonl",
    "--prompt-permission-mode",
    cfg.permissionMode,
    "--timeout",
    String(cfg.timeoutSeconds),
    "-o",
    lastMessageFile,
    "--result-file",
    resultFile,
  ];
  if (task.ephemeral) {
    args.push("--ephemeral");
  }
  if (cfg.buildProviderProfile) {
    args.push("--build-provider-profile", cfg.buildProviderProfile);
  }
  if (cfg.buildBaseModel) {
    args.push("--build-base-model", cfg.buildBaseModel);
  }
  return args;
}

export function buildIssueFixPrompt(params: {
  issueKey: string;
  rule: string;
  severity: string;
  type: string;
  filePath: string;
  line: number | null;
  message: string;
  maxChangedLines: number;
  feedback?: string | null | undefined;
}): string {
  const location = params.line !== null ? `${params.filePath}:${params.line}` : params.filePath;
  const lines = [
    `Fix ONE SonarQube issue safely with a minimal, local change.`,
    ``,
    `Issue key: ${params.issueKey}`,
    `Rule: ${params.rule}`,
    `Severity / Type: ${params.severity} / ${params.type}`,
    `Location: ${location}`,
    `Description: ${params.message}`,
    ``,
    `Strict rules:`,
    `- Edit ONLY the minimum code required to resolve this issue (max ${params.maxChangedLines} changed lines).`,
    `- Do NOT modify CI workflows, package.json, tsconfig, eslint, vitest, or sonar-project.properties.`,
    `- Do NOT delete or skip tests.`,
    `- Do NOT add NOSONAR, eslint-disable, @ts-ignore, or @ts-nocheck suppressions.`,
    `- Do NOT run git commit or git push (the caller verifies and commits).`,
    `- Preserve existing public behavior and keep code strictly typed.`,
  ];

  if (params.feedback) {
    lines.push(
      ``,
      `Previous attempt feedback (fix this too):`,
      params.feedback.slice(0, 1500),
    );
  }

  return lines.join("\n");
}

export class TirionRunner {
  private readonly cfg: TirionRunnerConfig;

  constructor(cfg: TirionRunnerConfig) {
    this.cfg = cfg;
  }

  async run(task: TirionTaskInput): Promise<TirionRunResult> {
    const tempDir = mkdtempSync(join(tmpdir(), "nightshift-tirion-"));
    const lastMessageFile = join(tempDir, "last-message.txt");
    const resultFile = join(tempDir, "result.json");
    const args = buildTirionArgs(this.cfg, task, lastMessageFile, resultFile);
    const startedAt = Date.now();

    return await new Promise<TirionRunResult>((resolvePromise) => {
      const child = execFile(
        this.cfg.bin,
        args,
        {
          cwd: task.cwd,
          timeout: (this.cfg.timeoutSeconds + 15) * 1000,
          maxBuffer: 16 * 1024 * 1024,
          signal: task.signal,
        },
        (error, stdout, stderr) => {
          const durationMs = Date.now() - startedAt;
          const parsed = parseTirionJsonlStream(String(stdout ?? ""));

          let fileMessage = "";
          try {
            fileMessage = readFileSync(lastMessageFile, "utf8").trim();
          } catch {
            // Optional file may not exist if Tirion exited early.
          }

          let resultCost = parsed.estimatedCostUsd;
          try {
            const rawResult = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
            if (typeof rawResult.cost_usd === "number" && Number.isFinite(rawResult.cost_usd)) {
              resultCost = Math.max(resultCost, rawResult.cost_usd);
            }
          } catch {
            // Optional result file.
          }

          rmSync(tempDir, { recursive: true, force: true });

          const rawCode = error && "code" in error && typeof error.code === "number" ? error.code : 0;
          const timedOut = Boolean(error && (error.killed || rawCode === 143));
          const exitCode = error ? (rawCode || (timedOut ? 143 : 1)) : 0;

          resolvePromise({
            exitCode,
            timedOut,
            durationMs,
            lastMessage: fileMessage || parsed.lastMessage,
            sessionId: parsed.sessionId,
            eventsCount: parsed.eventsCount,
            stderr: String(stderr ?? "").trim(),
            estimatedCostUsd: resultCost,
          });
        },
      );

      child.on("error", () => {
        // Handled cleanly in the execFile callback.
      });
    });
  }
}
