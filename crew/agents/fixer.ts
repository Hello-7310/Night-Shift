import type { GitWorktreeManager } from "../lib/git-worktree.js";
import { evaluateDiffGuardrails } from "../lib/guardrails.js";
import type { NightShiftLogger } from "../lib/logger.js";
import type { TirionRunner } from "../lib/tirion-runner.js";
import { buildIssueFixPrompt } from "../lib/tirion-runner.js";
import type { LedgerStore } from "../state/ledger.js";
import type { LedgerIssue } from "../types.js";

export interface FixerDeps {
  ledger: LedgerStore;
  logger: NightShiftLogger;
  worktrees: GitWorktreeManager;
  tirion: TirionRunner;
  allowedPathPrefixes: readonly string[];
  maxChangedLines: number;
  maxRetriesPerIssue: number;
  dryRun: boolean;
}

export async function runFixerForIssue(issueKey: string, deps: FixerDeps): Promise<LedgerIssue> {
  const issue = deps.ledger.getIssue(issueKey);
  if (!issue) {
    throw new Error(`Fixer cannot find issue ${issueKey} in ledger`);
  }

  const startedAt = Date.now();
  const branchName = issue.branchName;

  // Idempotency: if a fix commit already exists on the deterministic branch, NEVER re-run Tirion!
  if (!deps.dryRun && (await deps.worktrees.isGitRepository())) {
    const existingCommit = await deps.worktrees.getFixCommitOnBranch(branchName);
    if (existingCommit && !issue.lastFeedback) {
      deps.logger.info(
        "FIXER",
        `Skipping Tirion: existing fix commit ${existingCommit.slice(0, 8)} found on ${branchName}`,
        { issueKey },
      );
      if (issue.state === "TRIAGED") {
        deps.ledger.transition(issueKey, "BRANCHED", "FIXER", {
          reason: `Reused existing branch ${branchName}`,
        });
      }
      return deps.ledger.transition(issueKey, "FIXED", "FIXER", {
        reason: `Idempotent reuse of commit ${existingCommit.slice(0, 8)}`,
        patch: { commitSha: existingCommit },
        durationMs: Date.now() - startedAt,
      });
    }
  }

  // Step 1: Ensure isolated branch & git worktree (persist BRANCHED before invoking Tirion)
  let worktreePath = issue.worktreePath;
  if (issue.state === "TRIAGED") {
    if (!deps.dryRun) {
      const wt = await deps.worktrees.ensureWorktree(branchName, issueKey);
      worktreePath = wt.worktreePath;
    }
    deps.ledger.transition(issueKey, "BRANCHED", "FIXER", {
      reason: `Prepared isolated branch ${branchName}`,
      patch: { worktreePath },
    });
    deps.logger.info("FIXER", `Prepared worktree for ${branchName}`, {
      issueKey,
      stateFrom: "TRIAGED",
      stateTo: "BRANCHED",
    });
  }

  if (deps.dryRun) {
    deps.logger.info("FIXER", `[DRY_RUN] Would invoke Tirion on ${branchName}`, { issueKey });
    return deps.ledger.transition(issueKey, "FIXED", "FIXER", {
      reason: "Dry run simulated fix (no files modified)",
      patch: { commitSha: `dryrun-${issueKey.slice(0, 8)}` },
      durationMs: Date.now() - startedAt,
    });
  }

  if (!worktreePath) {
    const wt = await deps.worktrees.ensureWorktree(branchName, issueKey);
    worktreePath = wt.worktreePath;
  }

  // Step 2: Invoke Tirion headless (`tirion --prompt`)
  const attemptNumber = issue.attempts.length + 1;
  const attemptStartIso = new Date().toISOString();
  const prompt = buildIssueFixPrompt({
    issueKey: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    filePath: issue.filePath,
    line: issue.line,
    message: issue.message,
    maxChangedLines: deps.maxChangedLines,
    feedback: issue.lastFeedback,
  });

  deps.ledger.heartbeat("FIXER", issueKey);
  deps.logger.info("FIXER", `Running Tirion attempt #${attemptNumber} for ${issue.rule} (${issue.filePath})`, {
    issueKey,
  });

  const tirionResult = await deps.tirion.run({
    cwd: worktreePath,
    prompt,
    issueKey,
    ephemeral: false,
  });

  deps.ledger.recordLlmSpend(1, tirionResult.estimatedCostUsd);

  if (tirionResult.exitCode !== 0) {
    const errorMsg = tirionResult.timedOut
      ? `Tirion timed out after ${Math.round(tirionResult.durationMs / 1000)}s`
      : `Tirion exited with code ${tirionResult.exitCode}: ${tirionResult.stderr.slice(0, 300)}`;
    deps.ledger.recordAttempt(issueKey, {
      attempt: attemptNumber,
      startedAt: attemptStartIso,
      finishedAt: new Date().toISOString(),
      tirionExitCode: tirionResult.exitCode,
      error: errorMsg,
    });
    return handleFixFailure(issueKey, errorMsg, deps, Date.now() - startedAt);
  }

  // Step 3: Validate diff against strict safety guardrails
  const diff = await deps.worktrees.getWorkingDiff(worktreePath);
  const guard = evaluateDiffGuardrails(diff.stats, {
    allowedPathPrefixes: deps.allowedPathPrefixes,
    maxChangedLines: deps.maxChangedLines,
    patchText: diff.patch,
  });

  if (!guard.allowed) {
    const violationText = guard.violations.map((v) => `${v.code}: ${v.message}`).join("; ");
    await deps.worktrees.resetWorktree(worktreePath);
    deps.ledger.recordAttempt(issueKey, {
      attempt: attemptNumber,
      startedAt: attemptStartIso,
      finishedAt: new Date().toISOString(),
      tirionExitCode: tirionResult.exitCode,
      changedLines: diff.stats.totalChangedLines,
      filesTouched: diff.stats.files,
      error: `Guardrail rejected diff: ${violationText}`,
    });
    return handleFixFailure(issueKey, `Guardrail rejected diff: ${violationText}`, deps, Date.now() - startedAt);
  }

  // Step 4: Commit safe diff on nightshift/<issueKey>
  const commitMsg = `fix(sonar): resolve ${issue.rule} (${issue.key})`;
  const commitSha = await deps.worktrees.commitChanges(worktreePath, branchName, commitMsg);

  deps.ledger.recordAttempt(issueKey, {
    attempt: attemptNumber,
    startedAt: attemptStartIso,
    finishedAt: new Date().toISOString(),
    tirionExitCode: 0,
    changedLines: diff.stats.totalChangedLines,
    filesTouched: diff.stats.files,
    commitSha,
  });

  deps.logger.info("FIXER", `Committed ${commitSha.slice(0, 8)} (${diff.stats.rawStat}) on ${branchName}`, {
    issueKey,
    stateFrom: "BRANCHED",
    stateTo: "FIXED",
    durationMs: Date.now() - startedAt,
  });

  return deps.ledger.transition(issueKey, "FIXED", "FIXER", {
    reason: `Committed Tirion fix ${commitSha.slice(0, 8)} (${diff.stats.rawStat})`,
    durationMs: Date.now() - startedAt,
    patch: { commitSha, worktreePath, lastFeedback: null },
  });
}

function handleFixFailure(
  issueKey: string,
  reason: string,
  deps: FixerDeps,
  durationMs: number,
): LedgerIssue {
  const current = deps.ledger.getIssue(issueKey)!;
  if (current.retryCount < deps.maxRetriesPerIssue) {
    deps.logger.warn("FIXER", `${reason} (retry ${current.retryCount + 1}/${deps.maxRetriesPerIssue})`, {
      issueKey,
      durationMs,
    });
    return deps.ledger.transition(issueKey, "BRANCHED", "FIXER", {
      reason,
      durationMs,
      patch: { retryCount: current.retryCount + 1, lastFeedback: reason },
    });
  }
  deps.logger.error("FIXER", `${reason} — escalating to NEEDS_HUMAN`, {
    issueKey,
    stateFrom: current.state,
    stateTo: "NEEDS_HUMAN",
    durationMs,
  });
  return deps.ledger.transition(issueKey, "NEEDS_HUMAN", "FIXER", {
    reason,
    durationMs,
    patch: { failureReason: reason },
  });
}
