import type { GitHubClient } from "../lib/github-client.js";
import type { NightShiftLogger } from "../lib/logger.js";
import type { SonarClient } from "../lib/sonar-client.js";
import type { LedgerStore } from "../state/ledger.js";
import type { PullRequestCheckFailure, QualityGateStatus } from "../types.js";

export interface ScoutResult {
  discoveredCount: number;
  newCount: number;
  prFailures: PullRequestCheckFailure[];
  mainGate: QualityGateStatus | null;
}

export async function runScout(deps: {
  sonar: SonarClient;
  github: GitHubClient;
  ledger: LedgerStore;
  logger: NightShiftLogger;
  baseBranch: string;
}): Promise<ScoutResult> {
  const startedAt = Date.now();
  deps.logger.info("SCOUT", "Starting SonarQube issue & open PR scan.");

  const issues = await deps.sonar.searchOpenIssues();
  let newCount = 0;

  for (const issue of issues) {
    const { isNew } = deps.ledger.upsertIssueFromSonar(issue);
    if (isNew) {
      newCount += 1;
      deps.logger.info("SCOUT", `Discovered ${issue.severity} ${issue.type} (${issue.rule}) in ${issue.filePath}`, {
        issueKey: issue.key,
        stateFrom: null,
        stateTo: "DISCOVERED",
      });
    }
  }

  let mainGate: QualityGateStatus | null = null;
  if (deps.sonar.isConfigured) {
    try {
      mainGate = await deps.sonar.getQualityGateStatus({ branch: deps.baseBranch });
      deps.ledger.setMainGate(mainGate);
      deps.logger.info("SCOUT", `Main branch (${deps.baseBranch}) quality gate: ${mainGate.status}`);
    } catch (err) {
      deps.logger.warn(
        "SCOUT",
        `Could not read ${deps.baseBranch} quality gate: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Re-check open Night Shift PRs so CI/Sonar failures feed back to Fixer.
  const prFailures: PullRequestCheckFailure[] = [];
  if (deps.github.isConfigured) {
    const openPrs = await deps.github.listOpenNightShiftPrs();
    for (const pr of openPrs) {
      const failures = await deps.github.getFailedChecksForPr(pr);
      prFailures.push(...failures);

      if (failures.length > 0 && failures[0]?.issueKey) {
        const issueKey = failures[0].issueKey;
        const tracked = deps.ledger.getIssue(issueKey);
        if (tracked && (tracked.state === "PR_OPENED" || tracked.state === "DONE")) {
          const feedback = failures.map((f) => `${f.summary}: ${f.details}`).join("\n");
          if (tracked.state === "PR_OPENED") {
            deps.ledger.transition(issueKey, "BRANCHED", "SCOUT", {
              reason: `PR #${pr.number} check failed; returning to Fixer`,
              patch: { lastFeedback: feedback },
            });
            deps.ledger.recordEvent("PR_RECHECK", `PR #${pr.number} failed checks; re-queued ${issueKey}`, {
              issueKey,
            });
          }
        }
      }
    }
    deps.ledger.setOpenPrFailures(prFailures);
  }

  deps.logger.info(
    "SCOUT",
    `Scan complete: ${issues.length} open issues (${newCount} new), ${prFailures.length} PR check failure(s).`,
    { durationMs: Date.now() - startedAt },
  );

  return {
    discoveredCount: issues.length,
    newCount,
    prFailures,
    mainGate,
  };
}
