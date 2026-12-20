import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitWorktreeManager } from "../lib/git-worktree.js";
import type { NightShiftLogger } from "../lib/logger.js";
import type { SonarClient } from "../lib/sonar-client.js";
import type { LedgerStore } from "../state/ledger.js";
import type { LedgerIssue, QualityGateStatus } from "../types.js";

const execFileAsync = promisify(execFile);

export interface TestRunResult {
  passed: boolean;
  summary: string;
}

export type TestRunnerFn = (cwd: string, command: string) => Promise<TestRunResult>;

export async function defaultTestRunner(cwd: string, command: string): Promise<TestRunResult> {
  const parts = command.trim().split(/\s+/);
  const bin = parts[0];
  const args = parts.slice(1);
  if (!bin) {
    return { passed: false, summary: "Empty test command" };
  }
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    const combined = `${stdout}\n${stderr}`.trim().slice(-400);
    return { passed: true, summary: combined || "Tests passed" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { passed: false, summary: message.slice(-400) };
  }
}

export interface VerifierDeps {
  ledger: LedgerStore;
  logger: NightShiftLogger;
  worktrees: GitWorktreeManager;
  sonar: SonarClient;
  targetTestCommand: string;
  maxRetriesPerIssue: number;
  dryRun: boolean;
  runTests?: TestRunnerFn | undefined;
}

export async function runVerifierForIssue(issueKey: string, deps: VerifierDeps): Promise<LedgerIssue> {
  const issue = deps.ledger.getIssue(issueKey);
  if (!issue) {
    throw new Error(`Verifier cannot find issue ${issueKey} in ledger`);
  }

  const startedAt = Date.now();
  const testRunner = deps.runTests ?? defaultTestRunner;
  deps.ledger.heartbeat("VERIFIER", issueKey);

  if (deps.dryRun) {
    const gate: QualityGateStatus = {
      status: "OK",
      conditions: [],
      checkedAt: new Date().toISOString(),
    };
    if (issue.state === "FIXED") {
      deps.ledger.transition(issueKey, "TESTED", "VERIFIER", {
        reason: "[DRY_RUN] Tests simulated as passed",
      });
    }
    return deps.ledger.transition(issueKey, "GATE_PASSED", "VERIFIER", {
      reason: "[DRY_RUN] Quality gate simulated as OK",
      durationMs: Date.now() - startedAt,
      patch: { lastGateStatus: gate },
    });
  }

  // Step 1: Run target test suite if we are at FIXED
  if (issue.state === "FIXED") {
    if (!issue.worktreePath) {
      return deps.ledger.transition(issueKey, "NEEDS_HUMAN", "VERIFIER", {
        reason: "Missing worktree path for verification",
        patch: { failureReason: "Missing worktree path" },
      });
    }

    deps.logger.info("VERIFIER", `Running tests: ${deps.targetTestCommand}`, { issueKey });
    const testResult = await testRunner(issue.worktreePath, deps.targetTestCommand);

    if (!testResult.passed) {
      const reason = `Tests failed: ${testResult.summary}`;
      if (issue.retryCount < deps.maxRetriesPerIssue) {
        deps.logger.warn("VERIFIER", `${reason} — returning to Fixer`, {
          issueKey,
          durationMs: Date.now() - startedAt,
        });
        return deps.ledger.transition(issueKey, "BRANCHED", "VERIFIER", {
          reason,
          durationMs: Date.now() - startedAt,
          patch: { retryCount: issue.retryCount + 1, lastFeedback: reason },
        });
      }
      deps.logger.error("VERIFIER", `${reason} — escalating to NEEDS_HUMAN`, {
        issueKey,
        stateFrom: "FIXED",
        stateTo: "NEEDS_HUMAN",
      });
      return deps.ledger.transition(issueKey, "NEEDS_HUMAN", "VERIFIER", {
        reason,
        durationMs: Date.now() - startedAt,
        patch: { failureReason: reason },
      });
    }

    // Step 2: Push branch (never main!) before Sonar PR check
    await deps.worktrees.pushBranch(issue.branchName, issue.worktreePath);
    deps.ledger.transition(issueKey, "TESTED", "VERIFIER", {
      reason: `Tests passed and branch ${issue.branchName} pushed`,
      durationMs: Date.now() - startedAt,
    });
    deps.logger.info("VERIFIER", `Tests passed & pushed ${issue.branchName}`, {
      issueKey,
      stateFrom: "FIXED",
      stateTo: "TESTED",
    });
  }

  // Step 3: Poll SonarQube quality gate for PR or branch
  if (!deps.sonar.isConfigured) {
    return deps.ledger.transition(issueKey, "GATE_PASSED", "VERIFIER", {
      reason: "SonarQube not configured; skipped remote gate check",
      patch: {
        lastGateStatus: {
          status: "NONE",
          conditions: [],
          checkedAt: new Date().toISOString(),
        },
      },
    });
  }

  const refreshed = deps.ledger.getIssue(issueKey)!;
  const gate = await deps.sonar.waitForQualityGate(
    refreshed.prNumber !== null
      ? { pullRequest: refreshed.prNumber }
      : { branch: refreshed.branchName },
  );

  if (gate.status === "OK") {
    deps.logger.info("VERIFIER", `SonarQube quality gate PASSED`, {
      issueKey,
      stateFrom: refreshed.state,
      stateTo: "GATE_PASSED",
      durationMs: Date.now() - startedAt,
    });
    return deps.ledger.transition(issueKey, "GATE_PASSED", "VERIFIER", {
      reason: "SonarQube quality gate passed (OK)",
      durationMs: Date.now() - startedAt,
      patch: { lastGateStatus: gate },
    });
  }

  const failedConditions = gate.conditions
    .filter((c) => c.status === "ERROR")
    .map((c) => `${c.metricKey}=${c.actualValue ?? "?"} (threshold ${c.errorThreshold ?? "?"})`)
    .join(", ");
  const reason = `SonarQube quality gate ${gate.status}${failedConditions ? `: ${failedConditions}` : ""}`;

  if (refreshed.retryCount < deps.maxRetriesPerIssue) {
    deps.logger.warn("VERIFIER", `${reason} — returning to Fixer`, { issueKey });
    return deps.ledger.transition(issueKey, "BRANCHED", "VERIFIER", {
      reason,
      durationMs: Date.now() - startedAt,
      patch: {
        retryCount: refreshed.retryCount + 1,
        lastGateStatus: gate,
        lastFeedback: reason,
      },
    });
  }

  deps.logger.error("VERIFIER", `${reason} — escalating to NEEDS_HUMAN`, {
    issueKey,
    stateFrom: refreshed.state,
    stateTo: "NEEDS_HUMAN",
  });
  return deps.ledger.transition(issueKey, "NEEDS_HUMAN", "VERIFIER", {
    reason,
    durationMs: Date.now() - startedAt,
    patch: { lastGateStatus: gate, failureReason: reason },
  });
}
