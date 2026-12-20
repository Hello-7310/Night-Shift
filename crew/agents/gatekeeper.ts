import type { GitHubClient } from "../lib/github-client.js";
import type { NightShiftLogger } from "../lib/logger.js";
import type { LedgerStore } from "../state/ledger.js";
import type { LedgerIssue } from "../types.js";

export interface GatekeeperDeps {
  ledger: LedgerStore;
  logger: NightShiftLogger;
  github: GitHubClient;
  dryRun: boolean;
}

export function buildPullRequestBody(issue: LedgerIssue): string {
  const gateStatus = issue.lastGateStatus?.status ?? "UNKNOWN";
  const lines = [
    `## Night Shift Automated Fix`,
    ``,
    `| Field | Value |`,
    `| --- | --- |`,
    `| SonarQube Issue | \`${issue.key}\` |`,
    `| Rule | \`${issue.rule}\` |`,
    `| Severity / Type | ${issue.severity} / ${issue.type} |`,
    `| Location | \`${issue.filePath}${issue.line !== null ? `:${issue.line}` : ""}\` |`,
    `| Quality Gate | **${gateStatus}** |`,
    `| Commit | \`${issue.commitSha ?? "n/a"}\` |`,
    `| Attempts | ${issue.attempts.length} |`,
    ``,
    `### What changed`,
    issue.message,
    ``,
    `### Safety checklist`,
    `- Produced by **Tirion** (\`tirion --prompt\`) inside an isolated git worktree`,
    `- Orchestrated by **Omega** with crash-safe checkpoints`,
    `- Passed diff guardrails (allowlist, line limit, no test deletions, no rule suppressions)`,
    `- Passed test suite and SonarQube quality gate check before opening PR`,
    `- **Never auto-merged.** Please review and merge if it looks good.`,
  ];
  return lines.join("\n");
}

export async function runGatekeeperForIssue(
  issueKey: string,
  deps: GatekeeperDeps,
): Promise<LedgerIssue> {
  const issue = deps.ledger.getIssue(issueKey);
  if (!issue) {
    throw new Error(`Gatekeeper cannot find issue ${issueKey} in ledger`);
  }
  const startedAt = Date.now();
  deps.ledger.heartbeat("GATEKEEPER", issueKey);

  // Strict non-negotiable invariant: NEVER open a PR unless tests passed AND gate is OK (or dry-run / unconfigured).
  const gateStatus = issue.lastGateStatus?.status;
  if (gateStatus !== "OK" && gateStatus !== "NONE" && !deps.dryRun) {
    const reason = `Refused to open PR: SonarQube quality gate status is ${gateStatus ?? "MISSING"}`;
    deps.logger.error("GATEKEEPER", reason, {
      issueKey,
      stateFrom: issue.state,
      stateTo: "NEEDS_HUMAN",
    });
    return deps.ledger.transition(issueKey, "NEEDS_HUMAN", "GATEKEEPER", {
      reason,
      durationMs: Date.now() - startedAt,
      patch: { failureReason: reason },
    });
  }

  if (issue.prNumber !== null && issue.prUrl) {
    deps.logger.info("GATEKEEPER", `PR #${issue.prNumber} already open and gate passed; marking DONE.`, {
      issueKey,
      stateFrom: issue.state,
      stateTo: "DONE",
    });
    return deps.ledger.transition(issueKey, "DONE", "GATEKEEPER", {
      reason: `PR #${issue.prNumber} verified and ready for human review`,
      durationMs: Date.now() - startedAt,
    });
  }

  if (deps.dryRun || !deps.github.isConfigured) {
    const note = deps.dryRun
      ? "[DRY_RUN] Would open PR for verified branch"
      : "GitHub not configured; branch verified locally without opening PR";
    deps.logger.info("GATEKEEPER", note, {
      issueKey,
      stateFrom: issue.state,
      stateTo: "DONE",
    });
    return deps.ledger.transition(issueKey, "DONE", "GATEKEEPER", {
      reason: note,
      durationMs: Date.now() - startedAt,
    });
  }

  const prTitle = `fix(sonar): ${issue.rule} — ${issue.message.slice(0, 60)}`;
  const pr = await deps.github.createPullRequest({
    head: issue.branchName,
    title: prTitle,
    body: buildPullRequestBody(issue),
  });

  deps.logger.info("GATEKEEPER", `Opened PR #${pr.number} (${pr.url}) — awaiting human review.`, {
    issueKey,
    stateFrom: issue.state,
    stateTo: "PR_OPENED",
    durationMs: Date.now() - startedAt,
  });

  deps.ledger.transition(issueKey, "PR_OPENED", "GATEKEEPER", {
    reason: `Opened PR #${pr.number}`,
    patch: { prNumber: pr.number, prUrl: pr.url },
  });

  return deps.ledger.transition(issueKey, "DONE", "GATEKEEPER", {
    reason: `PR #${pr.number} opened with passing gate; never auto-merged`,
    durationMs: Date.now() - startedAt,
  });
}
